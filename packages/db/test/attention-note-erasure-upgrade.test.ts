import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

it.skipIf(databaseUrl() === null).each(['v0.3.5', 'v0.3.6'])(
  'keeps attention notes through an upgrade from %s, and through an erasure after it',
  async (from) => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-attention-notes-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const first = journal.entries.findIndex((e) => e.tag === '0385_attention_note_erasure');
      expect(journal.entries.slice(first, first + 3).map((e) => e.tag)).toEqual([
        '0385_attention_note_erasure',
        '0386_attention_note_repair',
        '0387_keep_attention_notes',
      ]);
      const upTo = (n: number) =>
        writeFile(path, JSON.stringify({ ...journal, entries: journal.entries.slice(0, n) }));
      const files = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
      const ledger = async () =>
        (
          await t?.superuser.query(
            'select hash, created_at::float8 as "when" from drizzle.__drizzle_migrations order by created_at',
          )
        )?.rows;

      await upTo(first);
      t = await freshDatabase({ migrationsFolder: folder });
      const ws = await seedWorkspace(t.system);
      // v0.3.6 ran these two; the runner no longer does.
      if (from === 'v0.3.6')
        for (const file of files.slice(first, first + 2)) {
          for (const statement of file.sql) await t.pool.query(statement);
          await t.pool.query(
            'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
            [file.hash, file.folderMillis],
          );
        }
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`with item as (
          insert into attention_items(principal, kind, source, source_key, service, reason)
          values ('workspace', 'issue', 'sink', 'crm', 'CRM', 'failed') returning id)
          insert into attention_activity(item_id, actor, action, key, comment, created_at)
          select id, 'user:ana', 'comment', 'note', 'kept', now() - interval '3 days' from item`),
      );
      const erase = () =>
        t?.db.redactor(ws, (tx) =>
          tx.execute(sql`insert into audit_events(actor_type, action, subjects)
            values ('user', 'member.redacted', ${JSON.stringify({ memberId: randomUUID() })}::jsonb)`),
        );
      if (from === 'v0.3.5') {
        // 0386 would clear the note for this erasure, and 0385's trigger for one
        // that an older process runs before 0387 commits.
        await erase();
        await upTo(first + 2);
        await runMigrations(t.pool, folder);
        await erase();
      }
      await runMigrations(t.pool);
      await erase();
      const { rows } = await t.db.tenant(ws, (tx) =>
        tx.execute(sql`select comment from attention_activity`),
      );
      expect(rows).toEqual([{ comment: 'kept' }]);

      const left = await t.superuser.query(`select
        (select count(*)::int from pg_trigger where tgname = 'erase_attention_notes') as triggers,
        to_regprocedure('public.erase_attention_notes()') as function,
        has_column_privilege('ocmgr_redactor', 'attention_activity', 'comment', 'select') as comment,
        has_column_privilege('ocmgr_redactor', 'attention_activity', 'workspace_id', 'select') as workspace,
        has_column_privilege('ocmgr_redactor', 'attention_activity', 'item_id', 'select') as item`);
      expect(left.rows).toEqual([
        { triggers: 0, function: null, comment: false, workspace: false, item: true },
      ]);

      // Skipped migrations are recorded as applied, so a later run repeats nothing.
      const applied = files.map((f) => ({ hash: f.hash, when: f.folderMillis }));
      expect(await ledger()).toEqual(applied);
      await runMigrations(t.pool);
      expect(await ledger()).toEqual(applied);
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
