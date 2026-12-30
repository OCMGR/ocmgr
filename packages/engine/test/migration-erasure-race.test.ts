import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { stageMigrationPage, startMigration } from '../src/migration/state.js';
import { type MigrationPage, MigrationRecord } from '../src/migration/types.js';
import { commitMigrationPage } from '../src/migration/worker.js';
import { redactMember } from '../src/redact.js';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
describe.skipIf(databaseUrl() === null)('migration erasure serialization', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it.each(['stage', 'commit'] as const)(
    '%s waits for erasure before checking tombstones',
    async (operation) => {
      const ws = await seedWorkspace(t.system);
      const run = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'csv');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'commonroom', sourceWorkspace: 'room' } })
          .where(eq(schema.connections.id, connectionId));
        return startMigration(tx, {
          connectionId,
          sourceWorkspace: 'room',
          datasets: [{ dataset: 'contacts', transport: 'bundle' }],
        });
      });
      const record = MigrationRecord.parse({
        version: 1,
        dataset: 'contacts',
        id: 'ada',
        name: 'Private Ada',
        extractedAt: '2026-09-01T00:00:00Z',
      });
      const page: MigrationPage = {
        records: [record],
        nextCursor: 'next',
        total: 2,
        rejected: 0,
        warnings: [],
      };
      await t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, { id: run.id, dataset: 'contacts', cursor: null, page }),
      );
      const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('missing identity');
      const erased = deferred(),
        release = deferred();
      const redaction = redactMember(
        {
          ...t.db,
          erasure: (workspace, fn, finish) =>
            t.db.erasure(
              workspace,
              async (tx) => {
                const result = await fn(tx);
                erased.resolve();
                await release.promise;
                return result;
              },
              finish,
            ),
        },
        ws,
        { memberId: identity.memberId, reason: 'concurrent erasure' },
      );
      await erased.promise;
      let pid = 0,
        settled = false;
      const write = t.db
        .tenant(ws, async (tx) => {
          const [backend] = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() pid`))
            .rows;
          if (!backend) throw new Error('missing backend pid');
          pid = backend.pid;
          const input = {
            id: run.id,
            dataset: 'contacts' as const,
            cursor: 'next',
            page: { ...page, nextCursor: null },
          };
          return operation === 'stage'
            ? stageMigrationPage(tx, input)
            : commitMigrationPage(tx, input);
        })
        .finally(() => {
          settled = true;
        });
      try {
        await expect
          .poll(
            async () => {
              if (settled) return 'completed without erasure fence';
              if (!pid) return 'starting';
              const result = await t.superuser.query(
                'select wait_event from pg_stat_activity where pid=$1',
                [pid],
              );
              return result.rows[0]?.wait_event;
            },
            { timeout: 2000 },
          )
          .toBe('advisory');
      } finally {
        release.resolve();
        await Promise.all([write, redaction]);
      }
      const pages = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages));
      expect(JSON.stringify(pages.map((p) => p.payload))).not.toContain('Private Ada');
      const observations = await t.db.tenant(ws, (tx) => tx.select().from(schema.observations));
      expect(observations.every((o) => o.redactedAt !== null)).toBe(true);
    },
  );
});
