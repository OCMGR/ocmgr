import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { loadReviewItems } from '../src/match.js';
import { measurePool } from './measure-pool.js';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision
 * and restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const work = (plan: Plan): number =>
  (plan['Actual Rows'] +
    (plan['Rows Removed by Filter'] ?? 0) +
    (plan['Rows Removed by Join Filter'] ?? 0)) *
    plan['Actual Loops'] +
  (plan.Plans ?? []).reduce((sum, child) => sum + work(child), 0);

type Shape = 'dense' | 'shared-a' | 'shared-b';

it.skipIf(databaseUrl() === null)(
  'bounds exact review-pair work with stale tenant statistics and shared endpoints',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    try {
      // Keep this fixture's absent-tenant estimates deterministic until each
      // explicit ANALYZE; changing autovacuum affects only this disposable DB.
      await t.superuser.query('alter table review_items set (autovacuum_enabled=false)');
      const seed = async (shape: Shape) => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          await tx.execute(sql`with seeded as (
            insert into members(id)
            select gen_random_uuid() from generate_series(1,${shape === 'dense' ? 300 : 5001})
            returning id
          ) insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connection}::uuid,'github',id::text,id from seeded`);
          if (shape === 'dense') {
            await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
              select a.id,b.id,0.8,1.2,'{}' from identities a cross join identities b
              where a.id<b.id limit 30000`);
          } else {
            await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
              select least(i.id,s.id),greatest(i.id,s.id),0.8,1.2,'{}' from identities i
              cross join(select id from identities order by id ${shape === 'shared-a' ? sql`asc` : sql`desc`} limit 1)s
              where i.id<>s.id`);
          }
        });
        const pairs = await t.db.tenant(ws, (tx) =>
          tx
            .select({ a: schema.reviewItems.aIdentityId, b: schema.reviewItems.bIdentityId })
            .from(schema.reviewItems)
            .orderBy(schema.reviewItems.aIdentityId, schema.reviewItems.bIdentityId)
            .limit(500),
        );
        expect(pairs).toHaveLength(500);
        return { ws, pairs };
      };
      const foreign = await seed('dense');
      await t.superuser.query('analyze identities; analyze review_items');
      for (const shape of ['dense', 'shared-a', 'shared-b'] as const) {
        const { ws, pairs } = await seed(shape);
        for (const analyzed of [false, true]) {
          if (analyzed) await t.superuser.query('analyze review_items');
          for (const count of [1, 500]) {
            const selected = pairs.slice(0, count);
            measured.statements.length = 0;
            const loaded = await db.tenant(ws, (tx) => loadReviewItems(tx, selected, true));
            // Endpoint guards alone would return cross-pairs in the dense
            // fixture. The exact filter must also preserve Drizzle row mapping.
            expect(
              new Set([...loaded.values()].map((r) => `${r.aIdentityId}:${r.bIdentityId}`)),
            ).toEqual(new Set(selected.map((r) => `${r.a}:${r.b}`)));
            expect([...loaded.values()].every((r) => r.createdAt instanceof Date)).toBe(true);
            const reads = measured.statements.filter(
              (s) => s.text.startsWith('select') && s.text.includes('from "review_items"'),
            );
            expect(reads).toHaveLength(1);
            const statement = reads[0];
            if (!statement) throw new Error('missing production review read');
            const query = sql.join(
              statement.text
                .split(/\$(\d+)/)
                .map((part, index) =>
                  index % 2 ? sql`${sql.param(statement.values[Number(part) - 1])}` : sql.raw(part),
                ),
              sql``,
            );
            const explained = await t.db.tenant(ws, (tx) =>
              tx.execute<{
                'QUERY PLAN': { Plan: Plan }[];
              }>(sql`explain(analyze,buffers,format json) ${query}`),
            );
            const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!plan) throw new Error('missing production review plan');
            // A single retained-history walk is acceptable; 30,000 × 500 nested
            // comparisons are not. Plan-dependent bounds run only in the benchmark.
            if (benchmark) expect(work(plan)).toBeLessThan(100000);
          }
        }
        const pair = pairs[0];
        const outside = foreign.pairs[0];
        if (!pair || !outside) throw new Error('missing pair');
        const normalized = await db.tenant(ws, (tx) =>
          loadReviewItems(
            tx,
            [
              pair,
              pair,
              { a: pair.b, b: pair.a },
              { a: pair.a.toUpperCase(), b: pair.b.toUpperCase() },
              { a: pair.a, b: pair.a },
              outside,
            ],
            true,
          ),
        );
        expect(normalized.size).toBe(1);
      }
    } finally {
      await t.close();
    }
  },
);
