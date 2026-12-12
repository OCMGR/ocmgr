import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('segment owner expand migration', () => {
  let t: TestDatabase;
  let folder: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ocmgr-segment-owner-'));
    await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
    const path = join(folder, 'meta/_journal.json');
    const journal = JSON.parse(await readFile(path, 'utf8'));
    const entry = journal.entries.find((e: { tag: string }) => e.tag.endsWith('_segment_owner'));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < entry.idx);
    await writeFile(path, JSON.stringify(journal));
    t = await freshDatabase({ migrationsFolder: folder });
  });
  afterAll(async () => {
    await t?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  it('backfills the earliest creation audit per tenant, leaves unaudited rows null, and preserves history', async () => {
    const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)] as const;
    const ids: string[] = [];
    for (const ws of workspaces) {
      await t.db.tenant(ws, async (tx) => {
        const rows = await tx.execute<{ id: string }>(
          sql`insert into segments(name) values ('Audited'), ('No audit') returning id`,
        );
        const id = rows.rows[0]?.id;
        if (!id) throw new Error('missing segment');
        ids.push(id);
        await tx.execute(sql`insert into audit_events(actor_type,actor_id,action,subjects,created_at) values
          ('user','original','segment.created',jsonb_build_object('segmentId',${id}::text),'2026-01-01'),
          ('api','later','segment.created',jsonb_build_object('segmentId',${id}::text),'2026-01-02'),
          ('system',null,'segment.updated',jsonb_build_object('segmentId',${rows.rows[1]?.id}::text),'2026-01-03')`);
      });
    }
    // An audit with the other tenant's id must never supply its creator.
    await t.db.tenant(workspaces[0], (tx) =>
      tx.execute(
        sql`insert into audit_events(actor_type,actor_id,action,subjects,created_at) values ('user','wrong-tenant','segment.created',jsonb_build_object('segmentId',${ids[1]}::text),'2025-01-01')`,
      ),
    );
    // Compare every column the original release recorded across the full upgrade.
    const auditQuery = `select id, workspace_id, actor_type, actor_id, action, subjects,
      before, after, reason, undo_of, group_id, created_at from audit_events order by id`;
    const before = await t.superuser.query(auditQuery);
    await runMigrations(t.pool);
    for (const ws of workspaces) {
      const rows = await t.db.tenant(ws, (tx) =>
        tx.execute(sql`select name, created_by from segments order by name`),
      );
      expect(rows.rows).toEqual([
        { name: 'Audited', created_by: { type: 'user', id: 'original' } },
        { name: 'No audit', created_by: null },
      ]);
    }
    const audit = await t.superuser.query(auditQuery);
    expect(audit.rows).toEqual(before.rows);
    await runMigrations(t.pool);
  });
});
