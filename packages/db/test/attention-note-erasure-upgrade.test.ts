import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'clears the attention notes that earlier erasures left, and no others',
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
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const erased = await seedWorkspace(t.system);
      const untouched = await seedWorkspace(t.system);
      for (const ws of [erased, untouched])
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`with item as (
            insert into attention_items(principal, kind, source, source_key, service, reason)
            values ('workspace', 'issue', 'sink', 'crm', 'CRM', 'failed') returning id)
            insert into attention_activity(item_id, actor, action, key, comment, created_at)
            select id, 'user:ana', 'comment', k, k, now() - age::interval
            from item, (values ('before', '3 days'), ('margin', '47.5 hours'), ('since', '46.5 hours')) n(k, age)`),
        );
      await t.superuser.query(
        `insert into audit_events(workspace_id, actor_type, action, subjects, created_at) values
          ($1, 'user', 'member.redacted', '{}', now() - interval '5 days'),
          ($1, 'user', 'member.redacted', '{}', now() - interval '2 days'),
          ($2, 'user', 'member.merged', '{}', now())`,
        [erased, untouched],
      );
      await runMigrations(t.pool);
      const notes = async (ws: string) =>
        (
          await t?.db.tenant(ws, (tx) =>
            tx.execute(sql`select key, comment from attention_activity order by created_at`),
          )
        )?.rows;
      expect(await notes(erased)).toEqual([
        { key: 'before', comment: null },
        // Within the hour after the erasure's own time.
        { key: 'margin', comment: null },
        { key: 'since', comment: 'since' },
      ]);
      expect(await notes(untouched)).toEqual([
        { key: 'before', comment: 'before' },
        { key: 'margin', comment: 'margin' },
        { key: 'since', comment: 'since' },
      ]);
      // An older redactor only writes the marker, which is enough.
      await t.db.redactor(erased, (tx) =>
        tx.execute(sql`insert into audit_events(actor_type, action, subjects)
          values ('user', 'member.redacted', ${JSON.stringify({ memberId: randomUUID() })}::jsonb)`),
      );
      expect((await notes(erased))?.map((n) => n.comment)).toEqual([null, null, null]);
      expect((await notes(untouched))?.map((n) => n.comment)).toEqual([
        'before',
        'margin',
        'since',
      ]);
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
