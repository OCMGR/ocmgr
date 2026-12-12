import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';

type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

/*
 * A keyset cursor deep in the history must start the index scan at the
 * cursor. Written only as `occurred_at < t or (occurred_at = t and id > x)`,
 * the cursor is a filter, not an index bound: the scan walks every newer row
 * and discards it (Fly Test: ~10k buffers a call on the busiest workspaces).
 * The plan shape is checked always; the row bound only with
 * DATABASE_PERFORMANCE_BENCHMARK=1, like every plan bound here.
 */
describe.skipIf(databaseUrl() === null)('deep activity keyset pages', () => {
  let t: TestDatabase;
  let workspace: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      // Date-only imports can put thousands of rows at one timestamp. A cursor
      // 8,000 rows in lands inside that tie in either direction.
      await tx.execute(sql`
        insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        select ${connection}::uuid, ${identity.id}::uuid, 'history:' || n, 'issue',
          '2026-01-01'::timestamptz + (case when n between 501 and 9500 then 5000 else n end) * interval '1 minute'
        from generate_series(1, 10002) n
      `);
    });
    await t.superuser.query('analyze');
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['newest', 'oldest'] as const)(
    'reads only the page after an %s-first cursor 8,000 rows in',
    async (sort) => {
      await t.db.tenant(workspace, async (tx) => {
        const direction = sort === 'oldest' ? sql`asc` : sql`desc`;
        const ordered = await tx.execute<{ id: string; at: string }>(sql`
          select id, occurred_at::text as at from activity_events
          order by occurred_at ${direction}, id`);
        const statements: SQL[] = [];
        const dialect = new PgDialect();
        const observed = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return (query: SQL) => {
              if (dialect.sqlToQuery(query).sql.includes('with activity_page as materialized'))
                statements.push(query);
              return target.execute(query);
            };
          },
        }) as TenantTx;
        // Cursors are bound to their read, so walk to row 8,000 the way a client would.
        let cursor: string | undefined;
        for (let walked = 0; walked < 8000; walked += 200) {
          const step = await listActivity(tx, { sort, limit: 200, ...(cursor ? { cursor } : {}) });
          cursor = step.nextCursor;
        }
        if (!cursor) throw new Error('Missing deep cursor');
        const page = await listActivity(observed, { sort, limit: 25, cursor });
        expect(page.events.map((event) => event.id)).toEqual(
          ordered.rows.slice(8000, 8025).map((row) => row.id),
        );
        const [statement] = statements;
        if (!statement) throw new Error('Missing activity page statement');
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, buffers, format json) ${statement}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('Missing query plan');
        const pageScans = nodes(plan).filter(
          (node) =>
            node['Relation Name'] === 'activity_events' &&
            node['Index Name'] ===
              (sort === 'oldest' ? 'activity_events_oldest_idx' : 'activity_events_occurred_idx'),
        );
        // Plan shape: the cursor's time is a start key of the index scan, not a filter.
        expect(pageScans.length, JSON.stringify(plan)).toBeGreaterThan(0);
        expect(pageScans.every((node) => /occurred_at/.test(node['Index Cond'] ?? ''))).toBe(true);
        if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
          const read = nodes(plan)
            .filter((node) => node['Relation Name'] === 'activity_events')
            .reduce(
              (sum, node) =>
                sum +
                (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) *
                  node['Actual Loops'],
              0,
            );
          expect(read, JSON.stringify(plan)).toBeLessThan(500);
        }
      });
    },
  );
});
