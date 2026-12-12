import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('agent privacy upgrade', () => {
  it('backfills existing workspaces, keys and field definitions without changing their identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-agent-privacy-upgrade-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
      const path = join(dir, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((entry) => entry.tag === '0259_young_gwen_stacy');
      if (!migration) throw new Error('Missing generated agent privacy migration');
      journal.entries = journal.entries.filter((entry) => entry.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: dir });
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into api_keys (name, prefix, secret_hash, created_by_type)
          values ('existing', 'existing-prefix', 'existing-hash', 'system')`);
        await tx.execute(sql`insert into custom_fields (key, name) values ('plan', 'Plan')`);
      });
      await runMigrations(t.pool);
      await t.db.tenant(ws, async (tx) => {
        expect((await tx.execute(sql`select agent_privacy from workspace_settings`)).rows).toEqual([
          { agent_privacy: 'standard' },
        ]);
        expect((await tx.execute(sql`select name, purpose from api_keys`)).rows).toEqual([
          { name: 'existing', purpose: 'integration' },
        ]);
        expect((await tx.execute(sql`select key, agent_visible from custom_fields`)).rows).toEqual([
          { key: 'plan', agent_visible: false },
        ]);
      });
    } finally {
      await t?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
