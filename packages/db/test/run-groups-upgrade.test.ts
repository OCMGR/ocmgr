import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

it.skipIf(databaseUrl() === null)(
  'backfills retained run groups in every tenant and supports old writers',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-run-groups-upgrade-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_connection_run_groups'));
      if (!migration) throw new Error('Missing group migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const fixtures: { ws: string; connection: string }[] = [];
      for (let n = 0; n < 2; n++) {
        const ws = await seedWorkspace(t.system);
        const connection = await t.db.tenant(ws, async (tx) => {
          const id = await seedConnection(tx);
          await tx.execute(sql`insert into ingest_runs(connection_id, kind, status, started_at)
          values (${id}::uuid, 'webhook', 'succeeded', '2000-01-01T01:00:00Z'),
                 (${id}::uuid, 'webhook', 'succeeded', '2000-01-01T02:00:00Z'),
                 (${id}::uuid, 'backfill', 'succeeded', '2000-01-02T01:00:00Z'),
                 (${id}::uuid, 'backfill', 'succeeded', '2000-01-02T02:00:00Z')`);
          await tx.execute(sql`insert into ingest_runs(connection_id, kind, status, started_at)
            select ${id}::uuid, 'webhook', 'succeeded', '2000-01-01T04:00:00Z'::timestamptz
            from generate_series(1, 1001)`);
          return id;
        });
        fixtures.push({ ws, connection });
      }
      await runMigrations(t.pool);
      for (const f of fixtures)
        await t.db.tenant(f.ws, async (tx) => {
          const groups =
            await tx.execute(sql`select g.id, count(r.id)::int pages from ingest_run_groups g
        join ingest_runs r on r.history_group_id = g.id group by g.id order by pages desc`);
          expect(groups.rows.map((r) => r.pages)).toEqual([1003, 1, 1]);
          // A pre-upgrade binary omits both columns; the trigger must fill them.
          await tx.execute(sql`insert into ingest_runs(connection_id, kind, status, started_at)
        values (${f.connection}::uuid, 'webhook', 'succeeded', '2000-01-01T03:00:00Z')`);
          expect(
            (await tx.execute(sql`select id from ingest_runs where history_group_id is null`)).rows,
          ).toEqual([]);
          expect((await tx.execute(sql`select id from ingest_run_groups`)).rows).toHaveLength(3);
        });
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
