import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'keeps attention notes through an upgrade from before v0.3.6, and through an erasure after it',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-attention-notes-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_attention_note_erasure'));
      if (!migration) throw new Error('Missing attention note erasure migration');
      const total = journal.entries.length;
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`with item as (
          insert into attention_items(principal, kind, source, source_key, service, reason)
          values ('workspace', 'issue', 'sink', 'crm', 'CRM', 'failed') returning id)
          insert into attention_activity(item_id, actor, action, key, comment, created_at)
          select id, 'user:ana', 'comment', 'note', 'kept', now() - interval '3 days' from item`),
      );
      // 0386 would have cleared a note from before this erasure.
      const erase = () =>
        t?.db.redactor(ws, (tx) =>
          tx.execute(sql`insert into audit_events(actor_type, action, subjects)
            values ('user', 'member.redacted', ${JSON.stringify({ memberId: randomUUID() })}::jsonb)`),
        );
      await erase();
      await runMigrations(t.pool);
      // 0385's trigger would have cleared it on this one.
      await erase();
      const { rows } = await t.db.tenant(ws, (tx) =>
        tx.execute(sql`select comment from attention_activity`),
      );
      expect(rows).toEqual([{ comment: 'kept' }]);
      const applied = await t.superuser.query(
        'select count(*)::int as n from drizzle.__drizzle_migrations',
      );
      expect(applied.rows[0]?.n).toBe(total);
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
