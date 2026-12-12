/** Monthly plan bounds; default execution retains recovery semantics on smaller history. */
import { schema, type TenantTx } from '@ocmgr/db';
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
import { strandedDeliveries } from '../src/routing/recovery.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const historyRows = benchmark ? 100000 : 1000;

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
const walk = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(walk)];
describe.skipIf(databaseUrl() === null)('routing recovery scan budget', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('leaves terminal history untouched and bounds benchmark cleanup scans', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const member = await seedIdentity(tx, connection);
      const [segment] = await tx.insert(schema.segments).values({ name: 'History' }).returning();
      if (!segment) throw new Error('missing segment');
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'History',
          segmentId: segment.id,
          eventTypes: ['segment.entered'],
          destinationConnectionId: connection,
          destinationChannelId: 'C1',
          enabled: true,
        })
        .returning();
      if (!rule) throw new Error('missing rule');
      await tx.execute(sql`insert into deliveries(rule_id,event_id,member_id,segment_id,transition,status,created_at,updated_at)
        select ${rule.id}::uuid, gen_random_uuid(), ${member.memberId}::uuid, ${segment.id}::uuid, 'entered',
          'skipped'::delivery_status, now()-interval '30 days', now()-interval '29 days'
        from generate_series(1,${historyRows})`);
    });
    // Fixture statistics only; never ANALYZE in the production recovery path.
    await t.superuser.query('analyze deliveries');
    await t.superuser.query('analyze routing_rules');
    const plans: Plan[] = [];
    await t.db.tenant(ws, async (tx) => {
      const measured = new Proxy(tx, {
        get(target, prop) {
          if (prop === 'execute')
            return async (query: SQL) => {
              if (benchmark && new PgDialect().sqlToQuery(query).sql.includes('from deliveries')) {
                const result = await target.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                  sql`explain (analyze, buffers, format json) ${query}`,
                );
                const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
                if (plan) plans.push(plan);
              }
              return target.execute(query);
            };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as TenantTx;
      expect(await strandedDeliveries(measured, new Date(), 100)).toEqual([]);
    });
    await t.db.tenant(ws, async (tx) => {
      const [row] = (
        await tx.execute<{ total: number; terminal: number }>(sql`
        select count(*)::int as total,
          count(*) filter(where status='skipped')::int as terminal from deliveries
      `)
      ).rows;
      expect(row).toEqual({ total: historyRows, terminal: historyRows });
      const events = (
        await tx.execute(sql`select id from outbound_events where topic='routing.delivered'`)
      ).rows;
      expect(events).toEqual([]);
    });
    if (!benchmark) {
      expect(plans).toEqual([]);
      return;
    }
    expect(plans.length).toBeGreaterThan(0);
    const deliveries = plans.flatMap(walk).filter((p) => p['Relation Name'] === 'deliveries');
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.some((p) => p['Node Type'] === 'Seq Scan')).toBe(false);
    expect(
      deliveries.reduce(
        (n, p) => n + (p['Rows Removed by Filter'] ?? 0) * (p['Actual Loops'] ?? 1),
        0,
      ),
    ).toBeLessThanOrEqual(100);
  });
});
