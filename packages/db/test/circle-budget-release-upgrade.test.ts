import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'keeps pending Circle releases on upgrade without exposing source config to the sweeper',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-circle-release-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_circle_budget_release'));
      if (!migration) throw new Error('Missing Circle release migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      for (const connector of ['circle', 'piece:typeform']) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`
        with c as (
          insert into connections (kind, name, config)
          values ('generic', ${connector}, jsonb_build_object('connector', ${connector}::text))
          returning id
        )
        insert into piece_states (connection_id, config, next_poll_at)
        select id, '{"releaseBudgetHolds":true,"other":123}', '2040-01-01' from c
      `),
        );
      }
      await runMigrations(t.pool);
      const result = await t.superuser.query(`select c.name, s.config, s.release_budget_holds
      from piece_states s join connections c on c.id = s.connection_id order by c.name`);
      expect(result.rows).toEqual([
        { name: 'circle', config: { other: 123 }, release_budget_holds: true },
        {
          name: 'piece:typeform',
          config: { releaseBudgetHolds: true, other: 123 },
          release_budget_holds: false,
        },
      ]);
      const marked = await t.db.sweeper((tx) =>
        tx.execute(sql`
      select next_poll_at = '2040-01-01'::timestamptz as unchanged from piece_states where release_budget_holds
    `),
      );
      expect(marked.rows).toEqual([{ unchanged: true }]);
      await expect(
        t.db.sweeper((tx) => tx.execute(sql`select config from piece_states`)),
      ).rejects.toThrow();
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
