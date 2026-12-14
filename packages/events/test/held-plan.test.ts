/**
 * A held page resumes at its saved commit position without reading the window.
 *
 * A full page saves `(seq, event id)`, and a row comparison across the two
 * tables bounds no index: without a scalar `c.seq` bound the planner reads
 * every event of the window and hash joins it, which is the per-page cost the
 * resume point exists to remove. This runs EXPLAIN on the statement
 * `processHeldPage` sends, as the app role under row security, over a seeded
 * window with fresh statistics.
 */
import { schema } from '@ocmgr/db';
import { eq, type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import type { DestinationView } from '../src/destinations.js';
import { HELD_PAGE, processHeldPage, setDestinationHeld } from '../src/held.js';
import type { EventsClient } from '../src/outpost.js';
import { seedDeliveryWorkspace } from './workspace.js';

const COMMITS = 4000;
const PER_COMMIT = 5;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};
const nodes = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('held page plans', () => {
  let t: TestDatabase;
  afterAll(async () => t?.close());
  beforeAll(async () => {
    t = await freshDatabase();
  });

  it('starts a resumed page at its commit, not at the window', async () => {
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
                    /from event_commits c\s+join outbound_events e/.test(
                      dialect.sqlToQuery(query).sql,
                    )
                  ) {
                    const explained = await target.execute<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
                      sql`explain (format json) ${query}`,
                    );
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
         select gen_random_uuid(), $1::uuid from generate_series(1, ${COMMITS})`,
        [ws],
      );
      await s.query(
        `insert into outbound_events (workspace_id, topic, payload, commit_id)
         select $1::uuid, 'member.merged',
           jsonb_build_object('member_id', gen_random_uuid(), 'merged_member_ids', '[]'::jsonb, 'method', 'review'),
           c.id
         from event_commits c cross join generate_series(1, ${PER_COMMIT})
         where c.workspace_id = $1::uuid`,
        [ws],
      );
    } finally {
      await s.query('alter table outbound_events enable trigger outbound_events_commit_token');
      await s.query('alter table outbound_events enable trigger outbound_events_commit_order');
    }
    // Resume inside a commit three quarters of the way through the window.
    const position = (
      await s.query<{ seq: string; id: string }>(
        `select c.seq::text as seq, min(e.id::text) as id
         from event_commits c join outbound_events e on e.commit_id = c.id
         where c.workspace_id = $1::uuid
         group by c.seq order by c.seq offset ${Math.floor(COMMITS * 0.75)} limit 1`,
        [ws],
      )
    ).rows[0];
    if (!position) throw new Error('No position');
    await s.query(
      'update destination_holds set recorded_through_seq = $2::bigint, recorded_through_id = $3::uuid where id = $1',
      [hold.id, position.seq, position.id],
    );
    await s.query('analyze outbound_events');
    await s.query('analyze event_commits');
    await processHeldPage(run, client, ws, hold.id, () => now);
    expect(plans).toHaveLength(1);
    const all = nodes(plans[0] as PlanNode);
    expect(
      all.filter((n) => n['Relation Name'] === 'outbound_events' && n['Node Type'] === 'Seq Scan'),
    ).toEqual([]);
    const commits = all.find((n) => n['Relation Name'] === 'event_commits' && n['Index Cond']);
    expect(commits?.['Index Cond']).toMatch(/seq >= /);
    // The page itself, at the tie: the rest of the resumed commit after the
    // saved id (never the saved id, already recorded), then the next commits
    // in (seq, id) order.
    const expected = (
      await s.query<{ id: string }>(
        `select e.id::text as id from event_commits c join outbound_events e on e.commit_id = c.id
         where c.workspace_id = $1::uuid and (c.seq, e.id) > ($2::bigint, $3::uuid)
         order by c.seq, e.id limit ${HELD_PAGE}`,
        [ws, position.seq, position.id],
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
  });
});
