/** Explain the real recording statement under tenant RLS, including a huge commit. */
import { schema } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import type { DestinationView } from '../src/destinations.js';
import {
  destinationWithHeld,
  HELD_PAGE,
  processHeldPage,
  setDestinationHeld,
} from '../src/held.js';
import { mcpAcknowledgementSince } from '../src/mcp-replay.js';
import type { EventsClient } from '../src/outpost.js';
import { analyzeHeld, bulkHeldEvents } from './held-bench-helpers.js';
import { seedDeliveryWorkspace } from './workspace.js';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Subplan Name'?: string;
  'Heap Fetches'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};
const nodes = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('held page plans', () => {
  let t: TestDatabase;
  afterAll(async () => t?.close());
  beforeAll(async () => {
    t = await freshDatabase();
    // Each tested 20k-row window is a small tenant slice, as in production.
    // Load 10x as many background rows once, even when running just one case.
    // Their older timestamps must not leak into either oldest-event result.
    for (let tenant = 0; tenant < 10; tenant++) {
      const other = await seedDeliveryWorkspace(t);
      await bulkHeldEvents(t, other, 20_000, 200, undefined, { spreadHours: 48 });
    }
  });

  it.each(['published', 'cancelled'] as const)(
    'counts a mixed-topic window with %s receipts using the covering index under RLS',
    async (receiptState) => {
      const ws = await seedDeliveryWorkspace(t);
      const now = new Date();
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const d: DestinationView = {
        id: 'cover-plan',
        type: 'webhook',
        topics: ['member.merged'],
        disabledAt: now.toISOString(),
        createdAt: new Date(now.getTime() - 48 * 3_600_000).toISOString(),
        target: 'https://example.test',
        config: {},
        recentFailures: 0,
        lastAttemptStatus: null,
      };
      const [hold] = await run((tx) =>
        tx
          .insert(schema.destinationHolds)
          .values({
            destinationId: d.id,
            disabledAt: now,
            since: now,
            topics: d.topics,
          })
          .returning(),
      );
      if (!hold) throw new Error('Missing count hold');
      await bulkHeldEvents(t, ws, 10_000, 200, hold, {
        noise: 10_000,
        spreadHours: 36,
        attempted: 100,
        receiptState,
      });
      await analyzeHeld(t, true);
      const plans: PlanNode[] = [];
      const dialect = new PgDialect();
      const explained: typeof run = (fn) =>
        run((tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                if (prop === 'execute')
                  return async (query: SQL) => {
                    const text = dialect.sqlToQuery(query).sql;
                    if (
                      text.includes('attempted as materialized') ||
                      text.includes('min(created_at)::text as since')
                    ) {
                      const result = await target.execute<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
                        sql`explain (analyze, buffers, format json) ${query}`,
                      );
                      const plan = result.rows[0]?.['QUERY PLAN'][0].Plan;
                      if (!plan) throw new Error('Missing count/oldest plan');
                      plans.push(plan);
                    }
                    return target.execute(query);
                  };
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ),
        );
      const expected = await run((tx) =>
        tx.execute<{ oldest: string; first: string }>(sql`
        select min(e.created_at) filter (where not exists (
          select 1 from destination_held_deliveries h where h.event_id = e.id and h.state = 'attempted'
        ))::text as oldest, min(e.created_at)::text as first
        from outbound_events e where e.topic = 'member.merged'
      `),
      );
      const oldest = expected.rows[0]?.oldest;
      const first = expected.rows[0]?.first;
      if (!oldest || !first) throw new Error('Missing count timestamps');
      expect(new Date(oldest).getTime()).toBeGreaterThan(new Date(first).getTime());
      expect((await destinationWithHeld(explained, d)).held).toEqual({
        count: 9900,
        oldestAt: new Date(oldest).toISOString(),
        keepHours: 72,
      });
      expect(plans).toHaveLength(1);
      const all = nodes(plans[0] as PlanNode);
      const totals = all.find((n) => n['Subplan Name'] === 'CTE totals');
      expect(totals, JSON.stringify(plans[0])).toBeDefined();
      const totalsPlan = JSON.stringify(totals);
      const scans = nodes(totals as PlanNode).filter(
        (n) => n['Relation Name'] === 'outbound_events',
      );
      expect(scans.length, totalsPlan).toBeGreaterThan(0);
      for (const scan of scans) {
        expect(scan['Index Name'], totalsPlan).toBe('outbound_events_sink_walk_cover_idx');
        expect(scan['Node Type'], totalsPlan).toBe('Index Only Scan');
        // Heap fetches depend on the visibility map and are measured by the count bench (HELD_BENCH_VACUUM).
      }
      // The attempted oldest event also executes the ordered re-seek branch.
      expect(
        all.filter(
          (n) =>
            n['Index Name'] === 'outbound_events_sink_walk_cover_idx' &&
            (n['Actual Loops'] ?? 0) > 0,
        ).length,
        JSON.stringify(plans[0]),
      ).toBeGreaterThanOrEqual(2);
      expect(await mcpAcknowledgementSince(explained, ['0'])).toEqual(new Date(first));
      expect(plans).toHaveLength(2);
      expect(
        nodes(plans[1] as PlanNode).some(
          (n) => n['Index Name'] === 'outbound_events_sink_walk_cover_idx',
        ),
        JSON.stringify(plans[1]),
      ).toBe(true);
    },
  );

  it.each([
    { commits: 4000, perCommit: 5 },
    { commits: 1, perCommit: 6000 },
  ])(
    'seeks within a commit without sorting it ($commits commits, $perCommit events each)',
    async ({ commits: commitCount, perCommit }) => {
      const ws = await seedDeliveryWorkspace(t);
      const plans: PlanNode[] = [];
      const dialect = new PgDialect();
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) =>
        t.db.tenant(ws, (tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                if (prop === 'execute')
                  return async (query: SQL) => {
                    if (
                      /from event_commits c\s+cross join lateral/.test(
                        dialect.sqlToQuery(query).sql,
                      )
                    ) {
                      const explained = await target.execute<{
                        'QUERY PLAN': [{ Plan: PlanNode }];
                      }>(sql`explain (format json) ${query}`);
                      const plan = explained.rows[0]?.['QUERY PLAN'][0].Plan;
                      if (plan) plans.push(plan);
                    }
                    return target.execute(query);
                  };
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ),
        );
      const now = new Date();
      let d: DestinationView = {
        id: 'plan',
        type: 'webhook',
        topics: ['member.merged'],
        disabledAt: null,
        createdAt: new Date(now.getTime() - 30 * 60_000).toISOString(),
        target: 'https://example.test',
        config: {},
        recentFailures: 0,
        lastAttemptStatus: null,
      };
      const client = {
        destination: async () => d,
        setDestinationFence: async () => undefined,
        setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
          d = { ...d, disabledAt: enabled ? null : now.toISOString() };
          return d;
        },
        attempts: async () => ({ attempts: [] }),
      } as unknown as EventsClient;
      await setDestinationHeld(
        run,
        client,
        ws,
        d.id,
        false,
        { type: 'system' },
        undefined,
        () => now,
      );
      const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
      if (!hold) throw new Error('Missing test hold');
      // Bulk, as the owner, with the commit triggers off: thousands of commits
      // inside the window without thousands of transactions.
      const s = t.superuser;
      await s.query('alter table outbound_events disable trigger outbound_events_commit_token');
      await s.query('alter table outbound_events disable trigger outbound_events_commit_order');
      try {
        await s.query(
          `insert into event_commits (id, workspace_id)
         select gen_random_uuid(), $1::uuid from generate_series(1, ${commitCount})`,
          [ws],
        );
        await s.query(
          `insert into outbound_events (workspace_id, topic, payload, commit_id)
         select $1::uuid, 'member.merged',
           jsonb_build_object('member_id', gen_random_uuid(), 'merged_member_ids', '[]'::jsonb, 'method', 'review'),
           c.id
         from event_commits c cross join generate_series(1, ${perCommit})
         where c.workspace_id = $1::uuid`,
          [ws],
        );
      } finally {
        await s.query('alter table outbound_events enable trigger outbound_events_commit_token');
        await s.query('alter table outbound_events enable trigger outbound_events_commit_order');
      }
      // Resume inside a commit three quarters of the way through the window.
      const position = (
        await s.query<{ seq: string; id: string; createdAt: string }>(
          `select c.seq::text as seq, e.id, e.created_at::text as "createdAt"
         from event_commits c join outbound_events e on e.commit_id = c.id
         where c.workspace_id = $1::uuid
         order by c.seq, e.created_at, e.id
         offset ${Math.floor(commitCount * perCommit * 0.75)} limit 1`,
          [ws],
        )
      ).rows[0];
      if (!position) throw new Error('No position');
      await s.query(
        'update destination_holds set recorded_through_seq = $2::bigint - 1, recording_seq = $2::bigint, recording_id = $3::uuid, recorded_through_created_at = $4::timestamptz where id = $1',
        [hold.id, position.seq, position.id, position.createdAt],
      );
      await s.query('analyze outbound_events');
      await s.query('analyze event_commits');
      await processHeldPage(run, client, ws, hold.id, () => now);
      expect(plans).toHaveLength(1);
      const all = nodes(plans[0] as PlanNode);
      expect(
        all.filter(
          (n) => n['Relation Name'] === 'outbound_events' && n['Node Type'] === 'Seq Scan',
        ),
      ).toEqual([]);
      expect(all.some((n) => n['Index Name'] === 'outbound_events_commit_created_idx')).toBe(true);
      // Sorting the bounded lateral output is fine. Sorting events before its
      // LIMIT would reread the whole large commit on every page.
      const checkCommit = (node: PlanNode, insideLimit = false) => {
        if (
          node['Node Type'] === 'Limit' &&
          nodes(node).some((n) => n['Relation Name'] === 'outbound_events') &&
          !nodes(node).some((n) => n['Relation Name'] === 'event_commits')
        ) {
          insideLimit = true;
        }
        if (insideLimit) expect(node['Node Type']).not.toMatch(/Sort/);
        for (const child of node.Plans ?? []) checkCommit(child, insideLimit);
      };
      checkCommit(plans[0] as PlanNode);
      const eventScan = all.find((n) => n['Index Name'] === 'outbound_events_commit_created_idx');
      expect(eventScan?.['Index Cond']).toMatch(/workspace_id/);
      expect(eventScan?.['Index Cond']).toMatch(/commit_id/);
      expect(eventScan?.['Index Cond']).toMatch(/ROW\(created_at, id\).* > ROW/);
      const commits = all.find((n) => n['Relation Name'] === 'event_commits' && n['Index Cond']);
      expect(commits?.['Index Cond']).toMatch(/seq >= /);
      // The page itself, at the tie: the rest of the resumed commit after the
      // saved id (never the saved id, already recorded), then the next commits
      // in (seq, created_at, id) order.
      const expected = (
        await s.query<{ id: string }>(
          `select e.id::text as id from event_commits c join outbound_events e on e.commit_id = c.id
         where c.workspace_id = $1::uuid and (c.seq, e.created_at, e.id) > ($2::bigint, $4::timestamptz, $3::uuid)
         order by c.seq, e.created_at, e.id limit ${HELD_PAGE}`,
          [ws, position.seq, position.id, position.createdAt],
        )
      ).rows.map((r) => r.id);
      const recorded = (
        await run((tx) =>
          tx
            .select({ eventId: schema.destinationHeldDeliveries.eventId })
            .from(schema.destinationHeldDeliveries)
            .where(eq(schema.destinationHeldDeliveries.holdId, hold.id)),
        )
      ).map((r) => r.eventId);
      expect(recorded).not.toContain(position.id);
      expect(new Set(recorded)).toEqual(new Set(expected));
    },
  );
});
