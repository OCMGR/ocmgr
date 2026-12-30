import { randomBytes } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import { heldVaultFence, lockWorkspace } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { initializeWorkspace } from '../src/default-reports.js';
import { createGatewayServer, gatewayServerRow } from '../src/gateway.js';
import { storeEphemeralReferences } from '../src/gateway-ephemeral.js';
import { type IngestInput, ingest } from '../src/ingest.js';
import { redactMember } from '../src/redact.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(databaseUrl() === null)('shared vault fence integration', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('creates the key and canary atomically through the production workspace initializer', async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `init:${randomBytes(32).toString('base64')}`);
    try {
      const ws = await seedWorkspace(h.system, undefined, undefined, initializeWorkspace);
      await h.db.tenant(ws, async (tx) => {
        expect(await tx.select().from(schema.workspaceKeys)).toHaveLength(1);
        expect(await tx.select().from(schema.vaultCanary)).toHaveLength(1);
      });
      let rolledBack = '';
      await expect(
        seedWorkspace(h.system, undefined, undefined, async (db, id) => {
          rolledBack = id;
          await initializeWorkspace(db, id);
          throw new Error('abort workspace initialization');
        }),
      ).rejects.toThrow('abort workspace initialization');
      await h.db.tenant(rolledBack, async (tx) => {
        expect(await tx.select().from(schema.workspaces)).toHaveLength(0);
        expect(await tx.select().from(schema.workspaceKeys)).toHaveLength(0);
        expect(await tx.select().from(schema.vaultCanary)).toHaveLength(0);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('serializes ephemeral deduplication on the gateway row under shared vault holders', async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `refs:${randomBytes(32).toString('base64')}`);
    const releaseFirst = gate(),
      firstStored = gate();
    let first: Promise<Map<string, string>> | undefined;
    let second: Promise<Map<string, string>> | undefined;
    let secondPid = 0;
    try {
      // Pre-create the key: a unique-key creation wait must not mask a missing row lock.
      const ws = await seedWorkspace(h.system, undefined, undefined, initializeWorkspace);
      const server = await h.db.tenant(ws, async (tx) => {
        const created = await createGatewayServer(
          tx,
          {
            slug: 'dedup',
            display_name: 'Dedup',
            url: 'https://vendor.example/mcp',
          },
          userActor,
        );
        return gatewayServerRow(tx, created.id);
      });
      const values = [{ kind: 'email' as const, value: 'unknown@example.test' }];
      first = h.db.tenant(ws, async (tx) => {
        const result = await storeEphemeralReferences(tx, server, values);
        expect(await heldVaultFence(tx)).toBe('shared');
        firstStored.release();
        await releaseFirst.promise;
        return result;
      });
      await firstStored.promise;
      second = h.db.tenant(ws, async (tx) => {
        const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        secondPid = pid.rows[0]?.pid ?? 0;
        await lockWorkspace(tx, 'shared');
        return storeEphemeralReferences(tx, server, values);
      });
      await vi.waitFor(
        async () => {
          const blocked = await h.superuser.query(
            'select cardinality(pg_blocking_pids($1)) > 0 as blocked',
            [secondPid],
          );
          expect(blocked.rows[0]?.blocked).toBe(true);
          const fence = await h.superuser.query(
            "select mode, granted from pg_locks where pid=$1 and locktype='advisory' and classid=20260910",
            [secondPid],
          );
          expect(fence.rows).toEqual([{ mode: 'ShareLock', granted: true }]);
        },
        { timeout: 5000, interval: 20 },
      );
      releaseFirst.release();
      expect(await second).toEqual(await first);
      await h.db.tenant(ws, async (tx) => {
        expect(await tx.select().from(schema.ephemeralRefs)).toHaveLength(1);
      });
    } finally {
      releaseFirst.release();
      await Promise.allSettled([...(first ? [first] : []), ...(second ? [second] : [])]);
      vi.unstubAllEnvs();
    }
  });

  it('erases the preceding writer and refuses personal data from a writer waiting on erasure', async () => {
    const ws = await seedWorkspace(h.system);
    const { connectionId, ingestRunId, target } = await h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      const target = await seedIdentity(tx, connectionId, { externalId: 'person' });
      const ingestRunId = await seedIngestRun(tx, connectionId);
      return { connectionId, ingestRunId, target };
    });
    const page = (value: string): IngestInput => ({
      connectionId,
      ingestRunId,
      // Exercise ingest's own vault-before-graph branch, not a test-only outer fence.
      crmAssertions: [],
      fragments: [
        {
          source: 'generic',
          connectionId,
          ingestRunId,
          externalId: 'person',
          field: 'name',
          value,
          verified: false,
          observedAt: new Date().toISOString(),
        },
      ],
      activities: [],
    });
    const firstWritten = gate(),
      releaseFirst = gate(),
      erasing = gate(),
      releaseErasure = gate();
    let eraserPid = 0,
      latePid = 0;
    const first = h.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, page('Before erasure'));
      expect(result.observations).toBe(1);
      expect(await heldVaultFence(tx)).toBe('shared');
      firstWritten.release();
      await releaseFirst.promise;
    });
    const observed: TenantDb = {
      ...h.db,
      erasure: (workspaceId, run, finish) =>
        h.db.erasure(
          workspaceId,
          async (tx) => {
            const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
            eraserPid = pid.rows[0]?.pid ?? 0;
            await lockWorkspace(tx);
            erasing.release();
            await releaseErasure.promise;
            // A's commit is visible before redactMember determines its scope.
            expect((await tx.select().from(schema.observations)).map((row) => row.value)).toContain(
              'Before erasure',
            );
            return run(tx);
          },
          finish,
        ),
    };
    const waitForFence = async (pid: () => number, mode: string) =>
      vi.waitFor(
        async () => {
          const waiting = await h.superuser.query(
            "select 1 from pg_locks where pid=$1 and locktype='advisory' and classid=20260910 and mode=$2 and not granted",
            [pid(), mode],
          );
          expect(waiting.rowCount).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
    let erase: ReturnType<typeof redactMember> | undefined;
    let late: Promise<Awaited<ReturnType<typeof ingest>>> | undefined;
    try {
      await firstWritten.promise;
      erase = redactMember(observed, ws, { memberId: target.memberId, reason: 'Fence test' });
      await waitForFence(() => eraserPid, 'ExclusiveLock');
      releaseFirst.release();
      await first;
      await erasing.promise;
      late = h.db.tenant(ws, async (tx) => {
        const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        latePid = pid.rows[0]?.pid ?? 0;
        return ingest(tx, page('During erasure'));
      });
      await waitForFence(() => latePid, 'ShareLock');
      releaseErasure.release();
      await erase;
      expect(await late).toMatchObject({ observations: 0, identitiesCreated: 0, erasedDropped: 1 });
      await h.db.tenant(ws, async (tx) => {
        const rows = await tx.select().from(schema.observations);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.value).toBeNull();
        // The erasure tombstone is the member.redacted audit row (ADR 0016), not
        // members.status, which marks a merge.
        const tombstones = await tx.execute(
          sql`select 1 from audit_events where action = 'member.redacted' and subjects->>'memberId' = ${target.memberId}`,
        );
        expect(tombstones.rows).toHaveLength(1);
      });
    } finally {
      releaseFirst.release();
      releaseErasure.release();
      await Promise.allSettled([first, ...(erase ? [erase] : []), ...(late ? [late] : [])]);
    }
  });
});
