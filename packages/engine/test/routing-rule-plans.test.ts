import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { deliveryStats } from '../src/delivery-stats.js';
import { evaluateActivity } from '../src/routing/evaluation.js';
import { sweepSegmentRoutes } from '../src/routing/segment-rules.js';
import {
  RULE_CONFIGURATION_SELECT,
  RULE_SELECT,
  type RuleConfigurationRow,
  type RuleRow,
  ruleConfigurationView,
  ruleView,
} from '../src/routing/shared.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface Plan {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  Plans?: Plan[];
}
const walk = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(walk)];
const dialect = new PgDialect();

describe.skipIf(databaseUrl() === null)('routing configuration ignores delivery history', () => {
  let t: TestDatabase;
  let ws: string;
  let activityId: string;
  let activityRule: string;
  let sinkId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const account = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      const [activity] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: account.id,
          ingestRunId: run,
          externalId: 'configuration-plan',
          type: 'message',
          occurredAt: new Date(),
        })
        .returning();
      if (!activity) throw new Error('missing activity');
      activityId = activity.id;
      const [segment] = await tx
        .insert(schema.segments)
        .values({ name: 'Configuration' })
        .returning();
      if (!segment) throw new Error('missing segment');
      const rules = await tx
        .insert(schema.routingRules)
        .values([
          {
            name: 'Activity',
            sourceKind: 'github',
            eventTypes: ['message'],
            filter: { not_team: false },
            destinationConnectionId: connection,
            destinationChannelId: 'C1',
            enabled: true,
            createdAt: new Date('2020-01-01'),
          },
          {
            name: 'Segment',
            segmentId: segment.id,
            eventTypes: ['segment.entered'],
            filter: { not_team: false },
            destinationConnectionId: connection,
            destinationChannelId: 'C2',
            enabled: true,
            createdAt: new Date('2020-01-01'),
          },
        ])
        .returning();
      if (!rules[0]) throw new Error('missing rule');
      activityRule = rules[0].id;
      await tx.execute(sql`insert into deliveries(rule_id,event_id,member_id,segment_id,transition,status,created_at,updated_at,error,posted_at)
        select r.id, gen_random_uuid(), ${account.memberId}::uuid, ${segment.id}::uuid,
          'entered', case when n % 2 = 0 then 'sent'::delivery_status else 'failed'::delivery_status end,
          now()-interval '30 days', now()-interval '29 days', case when n % 2 = 0 then null else 'test failure' end,
          case when n % 2 = 0 then now()-interval '29 days' else null end
        from routing_rules r cross join generate_series(1,25000) n`);
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'History',
          kind: 'crm',
          mapping: 'hubspot',
          mappingVersion: 1,
          connectionId: connection,
          topics: ['member.updated'],
        })
        .returning();
      if (!sink) throw new Error('missing sink');
      sinkId = sink.id;
      await tx.execute(sql`insert into sink_deliveries(sink_id,event_id,member_id,status,created_at,sent_at)
        select ${sinkId}::uuid, gen_random_uuid(), ${account.memberId}::uuid, 'sent',
          now()-interval '30 days', now()-interval '29 days' from generate_series(1,50000)`);
    });
    await t.superuser.query('analyze sink_deliveries');
    await t.superuser.query(
      'analyze deliveries; analyze routing_rules; analyze connections; analyze segments',
    );
  });
  afterAll(async () => {
    await t?.close();
  });

  it('preserves rule configuration while removing every delivery-history scan', async () => {
    await t.db.tenant(ws, async (tx) => {
      const before = (await tx.execute<RuleRow>(RULE_SELECT)).rows.map(ruleView);
      const after = (await tx.execute<RuleConfigurationRow>(RULE_CONFIGURATION_SELECT)).rows.map(
        ruleConfigurationView,
      );
      expect(after).toEqual(
        before.map(
          ({ deliveries: _d, lastFailure: _f, member: _m, ...configuration }) => configuration,
        ),
      );
      expect(
        before.every((row) => row.deliveries.sent === 12500 && row.deliveries.failed === 12500),
      ).toBe(true);
      expect(new PgDialect().sqlToQuery(RULE_CONFIGURATION_SELECT).sql).not.toMatch(
        /\bdeliveries\b/,
      );
      const measure = async (query: SQL) => {
        const result = await tx.execute<{
          'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
        }>(sql`explain(analyze,buffers,format json) ${query}`);
        const plan = result.rows[0]?.['QUERY PLAN'][0];
        if (!plan) throw new Error('missing plan');
        return plan;
      };
      if (benchmark) {
        const oldPlan = await measure(RULE_SELECT);
        const newPlan = await measure(RULE_CONFIGURATION_SELECT);
        expect(walk(newPlan.Plan).some((node) => node['Relation Name'] === 'deliveries')).toBe(
          false,
        );
        expect(oldPlan.Plan['Shared Hit Blocks']).toBeGreaterThan(
          newPlan.Plan['Shared Hit Blocks'] * 10,
        );
        writeFileSync(
          join(tmpdir(), 'ocmgr-routing-rule-performance.json'),
          JSON.stringify({
            beforeMs: oldPlan['Execution Time'],
            afterMs: newPlan['Execution Time'],
            beforeBuffers: oldPlan.Plan['Shared Hit Blocks'],
            afterBuffers: newPlan.Plan['Shared Hit Blocks'],
          }),
        );
      }
    });
  });

  it.each(['rule', 'sink'] as const)(
    'bounds both %s statistics reads over old history',
    async (kind) => {
      const ownerId = kind === 'rule' ? activityRule : sinkId;
      await t.db.tenant(ws, async (tx) => {
        const queries: SQL[] = [];
        const execute = tx.execute.bind(tx);
        const spy = vi.spyOn(tx, 'execute').mockImplementation((query) => {
          queries.push((query as SQL).getSQL());
          return execute(query);
        });
        try {
          const stats = await deliveryStats(tx, kind, [ownerId], 7);
          expect(stats.get(ownerId)?.lastDeliveredAt).not.toBeNull();
          expect(stats.get(ownerId)?.counts).toEqual({
            delivered: 0,
            failed: 0,
            skipped: 0,
            held: 0,
          });
        } finally {
          spy.mockRestore();
        }
        expect(queries).toHaveLength(2);
        if (benchmark) {
          const plans = [];
          for (const query of queries) {
            const result = await tx.execute<{
              'QUERY PLAN': { Plan: Plan }[];
            }>(sql`explain(analyze,buffers,format json) ${query}`);
            const plan = result.rows[0]?.['QUERY PLAN'][0];
            if (!plan) throw new Error('missing stats plan');
            plans.push(plan);
            expect(JSON.stringify(plan)).toContain('Index Cond');
            expect(JSON.stringify(plan)).not.toContain('Seq Scan');
            expect(plan.Plan['Shared Hit Blocks']).toBeLessThan(50);
            const relation = kind === 'rule' ? 'deliveries' : 'sink_deliveries';
            for (const node of walk(plan.Plan).filter((p) => p['Relation Name'] === relation))
              expect(node['Actual Rows'] * node['Actual Loops']).toBeLessThanOrEqual(1);
          }
          writeFileSync(
            join(tmpdir(), `ocmgr-${kind}-delivery-stats-plan.json`),
            JSON.stringify(plans),
          );
        }
      });
    },
  );

  it('uses configuration reads in both activity evaluation and segment sweeps', async () => {
    await t.db.tenant(ws, async (tx) => {
      const queries: string[] = [];
      const original = tx.execute.bind(tx);
      const spy = vi.spyOn(tx, 'execute').mockImplementation((query) => {
        queries.push(dialect.sqlToQuery((query as SQL).getSQL()).sql);
        return original(query);
      });
      try {
        const result = await evaluateActivity(tx as TenantTx, activityId);
        expect(result.matched).toEqual([activityRule]);
        expect(result.created).toHaveLength(1);
        expect(await sweepSegmentRoutes(tx as TenantTx)).toEqual([]);
      } finally {
        spy.mockRestore();
      }
      const configurationReads = queries.filter((q) =>
        q.includes('r.destination_connection_id, c.name as connection_name'),
      );
      expect(configurationReads).toHaveLength(2);
      expect(configurationReads.every((q) => !q.includes('deliveries'))).toBe(true);
    });
  });
});
