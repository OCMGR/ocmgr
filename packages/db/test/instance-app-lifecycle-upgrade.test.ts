import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('instance app lifecycle receipt upgrade', () => {
  it('copies the existing provider receipt IDs across tenants and excludes unrelated audit rows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-instance-app-upgrade-'));
    let t: TestDatabase | undefined;
    try {
      // Only SQL and the journal are needed to migrate to the previous release.
      await cp(MIGRATIONS_FOLDER, dir, {
        recursive: true,
        filter: (path) => !path.endsWith('_snapshot.json'),
      });
      const journalPath = join(dir, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
        entries: { tag: string; idx: number }[];
      };
      const migration = journal.entries.find((entry) =>
        entry.tag.endsWith('_instance_app_lifecycle_receipts'),
      );
      if (!migration) throw new Error('Missing lifecycle receipt migration');
      journal.entries = journal.entries.filter((entry) => entry.idx < migration.idx);
      await writeFile(journalPath, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: dir });
      const expected = [];
      for (const kind of ['github', 'slack']) {
        const ws = await seedWorkspace(t.system);
        const id = crypto.randomUUID();
        // Seed the pre-upgrade audit schema using only columns that existed then.
        const subjects = JSON.stringify({ kind, app: 'instance' });
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`insert into audit_events (id, actor_type, action, subjects) values
            (${id}::uuid, 'system', 'connection.app_uninstalled', ${subjects}::jsonb),
            (default, 'system', 'connection.updated', ${subjects}::jsonb)`),
        );
        expected.push({ id, workspace_id: ws });
      }
      await runMigrations(t.pool);
      const { rows } = await t.superuser.query(
        'select id, workspace_id from instance_app_lifecycle_receipts',
      );
      expect(rows).toHaveLength(expected.length);
      expect(rows).toEqual(expect.arrayContaining(expected));
    } finally {
      await t?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
