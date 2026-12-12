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
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('oldest-first activity query plan', () => {
  let t: TestDatabase;
  let workspace: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.execute(sql`
        insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        select ${connection}::uuid, ${identity.id}::uuid, 'history:' || n, 'issue',
          '2026-01-01'::timestamptz + n * interval '1 minute'
        from generate_series(1, 10002) n
      `);
    });
    await t.superuser.query('analyze');
  });
  afterAll(async () => {
    await t?.close();
  });

  it('reads the first and next real pages in index order with normal planner settings', async () => {
    await t.db.tenant(workspace, async (tx) => {
      const statements: SQL[] = [];
      const dialect = new PgDialect();
      const observed = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'execute') return Reflect.get(target, key, receiver);
          return (query: SQL) => {
            if (dialect.sqlToQuery(query).sql.includes('with activity_page as materialized')) {
              statements.push(query);
            }
            return target.execute(query);
          };
        },
      }) as TenantTx;
      const first = await listActivity(observed, { sort: 'oldest', limit: 25 });
      expect(first.events).toHaveLength(25);
      expect(first.nextCursor).toBeDefined();
      if (!first.nextCursor) throw new Error('Missing oldest-first cursor');
      const next = await listActivity(observed, {
        sort: 'oldest',
        limit: 25,
        cursor: first.nextCursor,
      });
      expect(next.events).toHaveLength(25);
      expect(new Set([...first.events, ...next.events].map((event) => event.id)).size).toBe(50);
      expect(statements).toHaveLength(2);
      for (const statement of statements) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, buffers, format json) ${statement}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        expect(plan).toBeDefined();
        if (!plan) throw new Error('Missing query plan');
        const tree = nodes(plan);
        // The final page may be sorted after tag decoration; the history must
        // arrive at the LIMIT in index order, without a full-history sort.
        const pageLimit = tree.find(
          (node) => node['Node Type'] === 'Limit' && node['Actual Rows'] === 26,
        );
        expect(pageLimit).toBeDefined();
        if (!pageLimit) throw new Error('Missing activity page LIMIT');
        expect(
          nodes(pageLimit).some((node) => /Sort/.test(node['Node Type'])),
          JSON.stringify(pageLimit),
        ).toBe(false);
        expect(tree.some((node) => node['Index Name'] === 'activity_events_oldest_idx')).toBe(true);
        expect(
          tree
            .filter((node) => node['Relation Name'] === 'activity_events')
            .every((node) => node['Node Type'] !== 'Seq Scan'),
        ).toBe(true);
      }
    });
  });
});
