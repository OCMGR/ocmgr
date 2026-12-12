/** Activity filters need tag identity, not three population counts. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { activityTagIds } from '../src/activity-tags.js';
import { getTag, getTagReference } from '../src/labels.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2000 : 80;
it.skipIf(databaseUrl() === null)(
  'resolves references without counts and preserves ID precedence, deletion and errors',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid() from generate_series(1,${size})`,
        );
        await tx.execute(
          sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from members`,
        );
        await tx.execute(
          sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)select connection_id,id,id::text||g,'comment',now() from identities cross join generate_series(1,3)g`,
        );
        const tag = (
          await tx.execute<{ id: string }>(sql`insert into tags(name)values('Target')returning id`)
        ).rows[0]?.id;
        if (!tag) throw Error('missing tag');
        await tx.execute(
          sql`insert into activity_tags(activity_event_id,tag_id)select id,${tag}::uuid from activity_events`,
        );
        return { ws, tag };
      });
    };
    try {
      for (const table of ['identities', 'activity_events', 'activity_tags', 'tags'])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const healthy = await seed();
      await t.superuser.query('analyze');
      for (const state of ['healthy', 'unseen']) {
        const f = state === 'healthy' ? healthy : await seed();
        await db.tenant(f.ws, async (tx) => {
          let start = performance.now();
          const full = await getTag(tx, 'Target');
          const fullElapsed = performance.now() - start;
          expect(full.activity_count).toBe(size * 3);
          measured.statements.length = 0;
          start = performance.now();
          expect(await activityTagIds(tx, [' Target ', f.tag, 'target'], 'tags')).toEqual([
            f.tag,
            f.tag,
            f.tag,
          ]);
          const elapsed = performance.now() - start;
          expect(measured.statements).toHaveLength(3);
          expect(
            measured.statements.every(
              (q) =>
                q.rows === 1 && !/count\(|explain|workspace_settings|activity_events/i.test(q.text),
            ),
          ).toBe(true);
          reports.push({ state, fullElapsed, elapsed, statements: [...measured.statements] });
          // Legacy imported UUID names remain readable. A real ID wins even when deleted.
          const named = (
            await tx.execute<{ id: string }>(
              sql`insert into tags(name)values(${f.tag})returning id`,
            )
          ).rows[0]?.id;
          const uuidName = '12345678-1234-4234-8234-123456789abc';
          const fallback = (
            await tx.execute<{ id: string }>(
              sql`insert into tags(name)values(${uuidName})returning id`,
            )
          ).rows[0]?.id;
          expect((await getTagReference(tx, f.tag)).id).toBe(f.tag);
          expect((await getTagReference(tx, uuidName)).id).toBe(fallback);
          await tx.execute(sql`update tags set deleted_at=now() where id=${f.tag}::uuid`);
          expect((await getTagReference(tx, f.tag)).deletedAt).not.toBeNull();
          expect((await getTag(tx, f.tag)).id).toBe(f.tag);
          await expect(activityTagIds(tx, [f.tag], 'activity_tags')).rejects.toThrow(
            `activity_tags: unknown tag "${f.tag}"`,
          );
          expect((await getTagReference(tx, named as string)).deletedAt).toBeNull();
          measured.statements.length = 0;
          await expect(activityTagIds(tx, [' missing ', 'also missing'], 'tags')).rejects.toThrow(
            'tags: unknown tag " missing "',
          );
          expect(measured.statements).toHaveLength(1);
          await expect(activityTagIds(tx, ['  '], 'tags')).rejects.toThrow(
            'tags: unknown tag "  "',
          );
          measured.statements.length = 0;
          expect(await activityTagIds(tx, [], 'tags')).toEqual([]);
          expect(measured.statements).toHaveLength(0);
        });
      }
      writeFileSync(
        join(tmpdir(), `ocmgr-tag-reference-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(reports, null, 2),
      );
    } finally {
      await t.close();
    }
  },
  90000,
);
