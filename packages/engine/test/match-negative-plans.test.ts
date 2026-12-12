import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { matchIdentities } from '../src/match.js';
import { markKeysCurrent } from './key-version-helper.js';
import { measurePool } from './measure-pool.js';

interface Plan {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision
 * and restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
/**
 * 8,000 members per tenant for the benchmark's row bounds. The default suite
 * needs only enough for 500 assertions and a stale estimate to be disproved.
 */
const size = benchmark ? 8000 : 1000;
function identityRows(plan: Plan): number {
  return (
    (plan['Relation Name'] === 'identities'
      ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops']
      : 0) + (plan.Plans ?? []).reduce((sum, child) => sum + identityRows(child), 0)
  );
}
it.skipIf(databaseUrl() === null)(
  'hydrates scoped rejection histories through their exact endpoints with current and stale statistics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const measurements: {
      state: string;
      scope: string;
      identityRows: number;
      milliseconds: number;
    }[] = [];
    try {
      await t.superuser.query(
        'alter table identities set(autovacuum_enabled=false);alter table negative_assertions set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const candidate = await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
          );
          // Put the selected accounts after unrelated accounts in member-index
          // order; a favorable prefix would hide a repeated whole-tenant scan.
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${conn}::uuid,'github',n::text,id from(select id,row_number()over(order by id desc)n from members)m`);
          const candidates = (
            await tx.execute<{ id: string }>(
              sql`select id from identities where external_id in('1','2') order by external_id`,
            )
          ).rows;
          if (!candidates[0]) throw Error('Missing candidate');
          await tx.insert(schema.identityKeys).values(
            candidates.map((i) => ({
              identityId: i.id,
              kind: 'email' as const,
              value: 'same@acme.example',
            })),
          );
          await tx
            .insert(schema.identityKeyCounts)
            .values({ kind: 'email', value: 'same@acme.example', n: 2 });
          // Mark these hand-written keys current, or matching would rebuild them
          // from the absent observations.
          await markKeysCurrent(tx);
          await tx.execute(sql`insert into negative_assertions(a_identity_id,b_identity_id,author_type,group_id)
          select least(a.id,b.id),greatest(a.id,b.id),'user',gen_random_uuid() from identities a cross join identities b
          where a.external_id='1' and b.external_id::int between 2 and 501`);
          return candidates[0].id;
        });
        return { ws, candidate };
      };
      const current = await seed();
      await t.superuser.query('analyze identities;analyze negative_assertions');
      const unseen = await seed();
      for (const fixture of [current, unseen]) {
        for (const scope of [[fixture.candidate], 'all'] as const) {
          measured.statements.length = 0;
          const report = await db.tenant(fixture.ws, (tx) => matchIdentities(tx, scope));
          expect(report.identities).toBe(scope === 'all' ? size : 2);
          expect(report.links.total).toBe(0);
          const reads = measured.statements.filter((s) =>
            s.text.includes('from "negative_assertions" inner join'),
          );
          expect(reads).toHaveLength(1);
          const read = reads[0];
          if (!read) throw Error('Missing assertion read');
          expect(read.text.includes('inner join lateral')).toBe(
            scope !== 'all' || fixture === unseen,
          );
          expect(read.rows).toBe(500);
          const query = sql.join(
            read.text
              .split(/\$(\d+)/)
              .map((s, i) => (i % 2 ? sql`${sql.param(read.values[Number(s) - 1])}` : sql.raw(s))),
            sql``,
          );
          const result = await db.tenant(fixture.ws, (tx) =>
            tx.execute<{ 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] }>(
              sql`explain(analyze,buffers,format json) ${query}`,
            ),
          );
          const root = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw Error('Missing plan');
          measurements.push({
            state: fixture === current ? 'current' : 'unseen',
            scope: scope === 'all' ? 'all' : 'selected',
            identityRows: identityRows(root),
            milliseconds: result.rows[0]?.['QUERY PLAN'][0]?.['Execution Time'] ?? 0,
          });
          // Rows read depend on the plan Postgres picks: benchmark only.
          if (benchmark)
            expect(identityRows(root)).toBeLessThanOrEqual(
              // Healthy set joins may scan both 8k tenants for both endpoints.
              scope === 'all' && fixture === current ? 33000 : 1000,
            );
          expect(
            await db.tenant(
              fixture.ws,
              async (tx) =>
                (
                  await tx.execute<{ n: number }>(
                    sql`select count(*)::int n from negative_assertions where revoked_at is null`,
                  )
                ).rows[0]?.n,
            ),
          ).toBe(500);
        }
      }
      for (const count of [0, 1]) {
        const ws = await seedWorkspace(t.system);
        await db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${count})`,
          );
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select ${conn}::uuid,'github',id::text,id from members`);
          measured.statements.length = 0;
          expect((await matchIdentities(tx, 'all')).identities).toBe(count);
          expect(
            measured.statements.some((s) =>
              s.text.includes('explain (format json) select id from "identities"'),
            ),
          ).toBe(false);
          expect(
            measured.statements
              .filter((s) => s.text.includes('from "negative_assertions"'))
              .every((s) => !s.text.includes('join lateral')),
          ).toBe(true);
        });
      }
    } finally {
      if (benchmark)
        writeFileSync(
          join(tmpdir(), 'ocmgr-match-negative-performance.json'),
          JSON.stringify(measurements, null, 2),
        );
      await t.close();
    }
  },
  60000,
);

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
