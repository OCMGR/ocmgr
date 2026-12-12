/** Review cards retain structural activity weights while selected accounts stay bounded. */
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
import { loadReviewQueue } from '../src/review-export.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2000 : 120;
const now = new Date('2026-10-15T12:00:00Z');
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
it.skipIf(databaseUrl() === null)(
  'bounds whole review queue reads across independent statistics and preserves structural weights',
  async () => {
    const t = await freshDatabase(),
      measured = measurePool(t.pool),
      db = createDb(measured.pool),
      reports: unknown[] = [];
    const tables = ['members', 'identities', 'activity_events', 'review_items'];
    try {
      await t.superuser.query(
        tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
      );
      const seed = async (n = size) => {
        const ws = await seedWorkspace(t.system);
        const expected = new Map<string, number>();
        await db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx, 'slack');
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,${n})`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${conn}::uuid,'slack',m.id::text||':'||g,m.id from members m cross join generate_series(1,3)g`,
          );
          // All-time merge weights intentionally include passive and payload-redacted rows.
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,payload)
      select i.connection_id,i.id::text,i.id,case when n%3=0 then 'member_joined' else 'message' end,${now}::timestamptz,case when n%2=0 then null else '{}'::jsonb end from(select i.*,dense_rank()over(order by member_id)n from identities i)i where n%10<>0`);
          const rows = (await tx.execute<{ id: string }>(sql`select id from members order by id`))
            .rows;
          rows.forEach((r, index) => {
            expected.set(r.id, (index + 1) % 10 === 0 ? 0 : 3);
          });
          if (rows[0]) {
            await tx.execute(
              sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,payload)select connection_id,'old:'||id,id,'message','2000-01-01',null from identities where member_id=${rows[0].id}::uuid order by id limit 1`,
            );
            expected.set(rows[0].id, 4);
          }
          // Prefer a pair containing the zero-activity tenth member, deterministically.
          await tx.execute(sql`with grouped as(select member_id,min(id::text)::uuid id from identities group by member_id),ordered as(select id,lead(id)over(order by member_id)next_id,row_number()over(order by member_id)n from grouped)
      insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown,activity_value)select least(id,next_id),greatest(id,next_id),0.5,0,'{}'::jsonb,case when n=10 then 1000 else 1 end from ordered where next_id is not null`);
        });
        return { ws, expected, n };
      };
      for (const state of [
        'healthy',
        'unseen',
        'activity_events',
        'identities',
        'reanalyzed',
        'tiny',
      ]) {
        await t.superuser.query('analyze');
        const f = await seed(state === 'tiny' ? 2 : size);
        if (!['unseen', 'tiny'].includes(state))
          await t.superuser.query(
            tables
              .filter((x) => ['healthy', 'reanalyzed'].includes(state) || x !== state)
              .map((x) => `analyze ${x}`)
              .join(';'),
          );
        for (const limit of state === 'tiny' ? [25] : [25, Math.min(500, size - 1)]) {
          measured.statements.length = 0;
          const start = performance.now();
          const queue = await db.tenant(f.ws, async (tx) => {
            if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
            return loadReviewQueue(tx, { limit, now });
          });
          const ms = performance.now() - start;
          expect(queue.total).toBe(f.n - 1);
          expect(queue.items).toHaveLength(Math.min(limit, f.n - 1));
          const wanted = new Set<string>();
          for (const item of queue.items) {
            for (const card of [item.a, item.b]) {
              expect(card.memberActivity).toBe(f.expected.get(card.memberId));
              expect(card.memberSize).toBe(3);
              wanted.add(card.memberId);
            }
            expect(item.actions.merge).toContain(`${item.a.memberActivity}`);
          }
          if (state !== 'tiny')
            expect([queue.items[0]?.a.memberActivity, queue.items[0]?.b.memberActivity]).toContain(
              0,
            );
          const reads = measured.statements.filter(
            (q) =>
              q.text.includes('count("activity_events"."id")') ||
              q.text.includes('count(a.id)::int as n'),
          );
          expect(reads).toHaveLength(Math.ceil(wanted.size / 500));
          const bounded = !['healthy', 'reanalyzed', 'tiny'].includes(state);
          for (const q of reads) expect(q.text.includes('left join lateral')).toBe(bounded);
          const plans: unknown[] = [];
          if (benchmark)
            for (const q of reads) {
              const result = await db.tenant(f.ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                return (
                  await tx.execute(
                    sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                  )
                ).rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
              });
              const p = result[0];
              if (!p) throw Error('Missing aggregate plan');
              expect(work(p.Plan)).toBeLessThan(size * 20);
              expect(
                (p.Plan['Shared Hit Blocks'] ?? 0) + (p.Plan['Shared Read Blocks'] ?? 0),
              ).toBeLessThan(size * 10);
              plans.push({ sql: q.text, ...p });
            }
          reports.push({ state, limit, ms, statements: measured.statements.length, plans });
        }
        // No selected accounts means no activity proof or structural aggregate.
        measured.statements.length = 0;
        const empty = await db.tenant(f.ws, (tx) => loadReviewQueue(tx, { limit: 0, now }));
        expect(empty.items).toEqual([]);
        expect(
          measured.statements.some(
            (q) =>
              q.text.includes('review_activity_sample') ||
              q.text.includes('count(a.id)::int as n') ||
              q.text.includes('count("activity_events"."id")') ||
              q.text.includes('explain (format json)'),
          ),
        ).toBe(false);
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'commonfolk-review-activity-final.json'),
        JSON.stringify(reports, null, 2),
      );
      await t.close();
    }
  },
  120000,
);
