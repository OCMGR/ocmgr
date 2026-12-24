/**
 * Real sweeper-role access plans, with terminal history much larger than the ready queue.
 * Set DATABASE_PERFORMANCE_BENCHMARK=1 for the 100,000-row before/after experiment.
 * Its index changes affect only the fresh, disposable database owned by this file.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import {
  EVENTS_PUBLISH_BATCH_SIZE,
  pendingEventWorkspaces,
  selectOwnedPublishDrain,
  selectPublishDrain,
} from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { pendingInboundPage } from '../src/inbound.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Actual Loops'?: number;
  'Shared Hit Blocks'?: number;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
type Explained = { 'QUERY PLAN': { Plan: PlanNode; 'Execution Time': number }[] };
const indexes = {
  inbound: `create index inbound_events_eligible_idx on inbound_events(coalesce(next_attempt_at,received_at),received_at,id,workspace_id)
    where dispatched_at is null and status in ('received','processed')`,
  outbound: `create index outbound_publications_claimable_idx on outbound_publications(workspace_id,created_at,id)
    where published_at is null and unpublished_at is null and publish_stopped_at is null
      and publish_job_id is null and attempts < 9
      and (attempts = 0 or publish_claimed_at is not null)`,
};
async function seed(t: TestDatabase, terminal: number) {
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, async (tx) => {
    const connection = await seedConnection(tx);
    await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,verified,status,received_at)
      select ${connection}::uuid,n::text,true,
             case when n <= ${terminal} then 'ignored'::inbound_status else 'received'::inbound_status end,
             now() - interval '2 days' + n * interval '1 second'
      from generate_series(1,${terminal + 100}) n`);
    // Everything automatic publishing must leave alone and that stays
    // unpublished, in thirds and older than the ready rows: owned by a job,
    // permanently stopped, and out of attempts with its owner gone.
    await tx.execute(sql`insert into outbound_events(topic,payload,created_at)
      select 'member.updated','{}'::jsonb, now() - interval '2 days' + n * interval '1 second'
      from generate_series(1,${terminal + 100}) n`);
    // Each row's ordinal comes from its own created_at (now() is fixed for the
    // transaction), so this is one scan. A self-join on row_number() planned as
    // a nested loop once an earlier seed's ANALYZE left 1-row estimates, and
    // took over 30 s on the slower CI machine.
    const n = sql`round(extract(epoch from created_at - (now() - interval '2 days')))::int`;
    await tx.execute(sql`update outbound_publications set
      publish_job_id = case when ${n} <= ${terminal} and ${n} % 3 = 0 then gen_random_uuid() end,
      publish_stopped_at = case when ${n} <= ${terminal} and ${n} % 3 = 1 then now() end,
      attempts = case when ${n} > ${terminal} or ${n} % 3 = 0 then 0 when ${n} % 3 = 1 then 1 else 9 end,
      publish_claimed_at = case when ${n} <= ${terminal} and ${n} % 3 = 2 then now() end`);
    // Unpublished history must never become automatic work again.
    const history = await tx.execute<{
      id: string;
    }>(sql`insert into outbound_events(topic,payload,created_at)
      select 'member.updated','{}'::jsonb, now() - interval '10 days' + n * interval '1 second'
      from generate_series(1,${terminal}) n returning id`);
    await tx.execute(sql`update outbound_publications set unpublished_at = now(), last_error = 'unpublished'
      where id = any(${sql.param(history.rows.map((r) => r.id))}::uuid[])`);
  });
  await t.superuser.query(
    `insert into workspace_settings(workspace_id, events_delivery_since)
     values ($1, now() - interval '3 days')
     on conflict (workspace_id) do update set events_delivery_since = excluded.events_delivery_since`,
    [ws],
  );
  await t.superuser.query('vacuum analyze inbound_events');
  await t.superuser.query('vacuum analyze outbound_events');
  await t.superuser.query('vacuum analyze outbound_publications');
  return ws;
}
/** One statement as the pg driver received it. */
interface Sent {
  text: string;
  values: unknown[];
}
/**
 * What the sweeps send: the real query builders, under their real roles,
 * captured as the pg driver received them, so the plan test EXPLAINs the
 * reads the sweep and a lane actually send, against the claimable index. A
 * hand-typed copy of the predicate would let the sweep's real WHERE clause
 * (`automaticDeliveryEligible`) drift away from the index unnoticed.
 */
const sweepMeasurements = new WeakMap<TestDatabase, ReturnType<typeof measurePool>>();
async function sweeps(t: TestDatabase) {
  const measured = sweepMeasurements.get(t) ?? measurePool(t.pool);
  sweepMeasurements.set(t, measured);
  measured.statements.length = 0;
  const db = createDb(measured.pool);
  const one = (table: string): Sent => {
    // The inbound read is a builder's select; workspace discovery is raw SQL
    // opening with its recursive CTE, and names the table unquoted.
    const reads = new RegExp(`from "?${table}"?\\b`);
    const sent = measured.statements.filter(
      (s) => /^\s*(select|with)\b/i.test(s.text) && reads.test(s.text),
    );
    expect(sent).toHaveLength(1);
    measured.statements.length = 0;
    return sent[0] as Sent;
  };
  // A fresh recovery walk starts here; later ticks may resume with a cursor.
  const inbound = await db.sweeper((tx) => pendingInboundPage(tx, 1000, new Date()));
  const inboundSent = one('inbound_events');
  const outbound = await db.eventSweep((tx) => pendingEventWorkspaces(tx));
  const outboundSent = one('outbound_publications');
  return {
    inbound: { result: inbound, sent: inboundSent },
    outbound: { result: outbound, sent: outboundSent },
  };
}
/**
 * EXPLAIN the captured statement as the driver sent it: its own text and its
 * own parameter list, bound by `pg` exactly as the sweep's were.
 * Rebuilding a drizzle fragment by splitting the text on `$n` would misbind a
 * literal `$1` or dollar-quoted body. Run on the client of a real sweeper
 * transaction, so the role and its narrow grants are the sweep's own.
 */
const explainers = new WeakMap<TestDatabase, (sent: Sent) => Promise<Explained | undefined>>();
async function explainSent(t: TestDatabase, sent: Sent): Promise<Explained | undefined> {
  let explain = explainers.get(t);
  if (explain === undefined) {
    let client: pg.PoolClient | undefined;
    const pool = new Proxy(t.pool, {
      get(target, prop, receiver) {
        if (prop === 'connect')
          return async () => {
            client = await target.connect();
            return client;
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const db = createDb(pool);
    // These fixture calls are serial. Reuse the handle so connection listeners
    // belong to the fixture, rather than adding another pair per explanation.
    explain = (query) =>
      db.sweeper(async () => {
        if (client === undefined) throw new Error('the sweeper transaction leased no client');
        const explained = await client.query<Explained>(
          `explain (analyze, buffers, format json) ${query.text}`,
          query.values,
        );
        return explained.rows[0];
      });
    explainers.set(t, explain);
  }
  return explain(sent);
}
async function plans(
  t: TestDatabase,
  checkResults?: (results: Awaited<ReturnType<typeof sweeps>>) => void,
) {
  // EXPLAIN exactly what the recovery functions send, under their actual
  // maintenance roles, including the deliberately narrow SELECT grants.
  const results = await sweeps(t);
  checkResults?.(results);
  const { inbound: sentInbound, outbound: sentOutbound } = results;
  return {
    inbound: benchmark ? await explainSent(t, sentInbound.sent) : undefined,
    outbound: benchmark ? await explainSent(t, sentOutbound.sent) : undefined,
  };
}
/**
 * A drain lane's claim read, as the tenant under row security: the builder's
 * own statement, which is where the delivery boundary is applied. EXPLAIN
 * takes no row lock that outlives its transaction and claims nothing.
 */
async function drainPlan(t: TestDatabase, ws: string): Promise<Explained | undefined> {
  return t.db.tenant(ws, async (tx) => {
    const selection = selectPublishDrain(tx);
    const text = selection.toSQL().sql;
    expect(text).toContain('attempts < 9');
    expect(text).toContain('events_delivery_since');
    expect(await selection).toHaveLength(EVENTS_PUBLISH_BATCH_SIZE);
    if (!benchmark) return undefined;
    const explained = await tx.execute(
      sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
    );
    return explained.rows[0] as Explained;
  });
}
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const removed = (node: PlanNode): number =>
  walk(node).reduce((n, p) => n + (p['Rows Removed by Filter'] ?? 0), 0);

describe.skipIf(databaseUrl() === null)('recovery queue access plans', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('reads the small ready queue without scanning retained terminal history', async () => {
    const ws = await seed(t, 10000);
    const sent = await sweeps(t);
    expect(sent.inbound.result).toHaveLength(100);
    // The outbound sweep names workspaces; their drain lanes claim the rows.
    expect(sent.outbound.result).toEqual([{ workspaceId: ws }]);
    // The statements are the builders' own: the eligibility predicate and
    // the index's predicate are in them, not in a copy kept here.
    expect(sent.inbound.sent.text).toContain('"dispatched_at" is null');
    expect(sent.outbound.sent.text).toContain('unpublished_at is null');
    expect(sent.outbound.sent.text).toContain('attempts < 9');
    const result = await plans(t);
    const drain = await drainPlan(t, ws);
    if (benchmark) {
      for (const [kind, explained] of Object.entries({ ...result, drain })) {
        const plan = explained?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('missing recovery plan');
        expect(plan['Actual Rows']).toBe(
          { inbound: 100, outbound: 1, drain: EVENTS_PUBLISH_BATCH_SIZE }[kind],
        );
        expect(walk(plan).map((node) => node['Index Name'])).toContain(
          kind === 'inbound'
            ? 'inbound_events_eligible_idx'
            : 'outbound_publications_claimable_idx',
        );
        // The index holds only eligible work: no terminal row is read and discarded.
        expect(removed(plan)).toBe(0);
        // Ten thousand owned, stopped and exhausted rows sit before the ready
        // ones. Through the broader pending index the claim read every one.
        if (kind === 'drain') {
          expect(
            walk(plan)
              .filter((n) => n['Relation Name'] === 'workspace_settings')
              .map((n) => n['Actual Loops']),
          ).toEqual([1]);
        }
        if (kind !== 'inbound') expect(plan['Shared Hit Blocks']).toBeLessThan(200);
      }
    }
  });
  it('seeks an empty owner, a full recovery page and its short tail under tenant RLS', async () => {
    const ws = await seed(t, 10000);
    const owner = randomUUID();
    const assigned = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update outbound_publications set publish_job_id = ${owner}::uuid
      where id in (select id from outbound_publications where publish_job_id is not null limit ${EVENTS_PUBLISH_BATCH_SIZE + 5}) returning id`),
    );
    expect(assigned.rows).toHaveLength(EVENTS_PUBLISH_BATCH_SIZE + 5);
    // One owner holding thousands of rows: a scan and sort of its rows would
    // pass a per-row bound with a small owner, so the page cost must not grow.
    const busy = randomUUID();
    const busyRows = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update outbound_publications set publish_job_id = ${busy}::uuid
      where id in (select id from outbound_publications where publish_job_id is not null
        and publish_job_id <> ${owner}::uuid limit 3000) returning id`),
    );
    expect(busyRows.rows).toHaveLength(3000);
    await t.superuser.query('analyze outbound_events');
    await t.superuser.query('analyze outbound_publications');
    for (const [id, expected] of [
      [randomUUID(), 0],
      [owner, EVENTS_PUBLISH_BATCH_SIZE],
      [busy, EVENTS_PUBLISH_BATCH_SIZE],
    ] as const) {
      await t.db.tenant(ws, async (tx) => {
        const selection = selectOwnedPublishDrain(tx, id);
        const page = await selection;
        expect(page).toHaveLength(expected);
        if (id === owner) {
          // More than one page is owned: exercise the default limit and then
          // keyset past it, rather than accepting an accidentally short fixture.
          const tail = await selectOwnedPublishDrain(tx, id, page.at(-1)?.id);
          expect(tail).toHaveLength(5);
          expect(new Set([...page, ...tail].map((row) => row.id)).size).toBe(
            EVENTS_PUBLISH_BATCH_SIZE + 5,
          );
          expect(await selectOwnedPublishDrain(tx, id, tail.at(-1)?.id)).toHaveLength(0);
        }
        if (!benchmark) return;
        const result = await tx.execute(
          sql`explain (analyze, buffers, format json) ${selection.getSQL()}`,
        );
        const plan = (result.rows[0] as Explained)['QUERY PLAN'][0]?.Plan;
        if (!plan) throw Error('missing owner lookup plan');
        expect(walk(plan).map((node) => node['Index Name'])).toContain(
          'outbound_publications_publish_owner_idx',
        );
        expect(removed(plan)).toBe(0);
        // The boundary is read at most once, even for a full owner page.
        // A missing owner can skip the lookup entirely.
        for (const node of walk(plan).filter((n) => n['Relation Name'] === 'workspace_settings'))
          expect(node['Actual Loops']).toBeLessThanOrEqual(1);
        // Keep room for the owner index and the body probes and locks.
        expect(plan['Shared Hit Blocks']).toBeLessThan(8 * EVENTS_PUBLISH_BATCH_SIZE + 16);
      });
    }
  });
  it('bounds an eligible page without sorting a large held-back backlog', async () => {
    // Receipts a paused connection holds back are the oldest. Ordered by
    // arrival they would fill every batch; ordered by eligibility, through
    // the index, the read stops after a page and sorts nothing.
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(sql`insert into inbound_events(connection_id,provider_event_id,verified,status,received_at,next_attempt_at)
        select ${connection}::uuid,'held-'||n::text,true,'received',
          now() - interval '1 day',
          case when n <= 10000 then now() - interval '1 hour' else now() + interval '1 hour' end
        from generate_series(1,20000) n`);
    });
    await t.superuser.query('vacuum analyze inbound_events');
    const plan = (
      await plans(t, ({ inbound }) => {
        expect(inbound.result).toHaveLength(1000);
      })
    ).inbound?.['QUERY PLAN'][0]?.Plan;
    if (benchmark) {
      if (!plan) throw new Error('missing inbound eligibility plan');
      expect(plan['Actual Rows']).toBe(1000);
      const nodes = walk(plan);
      expect(nodes.map((node) => node['Index Name'])).toContain('inbound_events_eligible_idx');
      expect(nodes.some((node) => node['Node Type']?.includes('Sort'))).toBe(false);
      expect(plan['Shared Hit Blocks']).toBeLessThan(2000);
    }
    // Explain the real keyset query too: checking only its first page would
    // miss a cursor predicate that filters an ever-growing prefix after scan.
    const first = (await sweeps(t)).inbound.result;
    const measured = sweepMeasurements.get(t);
    if (!measured || !first.at(-1)) throw new Error('missing recovery page');
    measured.statements.length = 0;
    const tail = await createDb(measured.pool).sweeper((tx) =>
      pendingInboundPage(tx, 1000, new Date(), first.at(-1)),
    );
    expect(tail).toHaveLength(1000);
    expect(new Set([...first, ...tail].map((row) => row.id)).size).toBe(2000);
    const seek = measured.statements.find((statement) =>
      statement.text.includes('from "inbound_events"'),
    );
    if (!seek) throw new Error('missing recovery seek');
    if (benchmark) {
      const seekPlan = (await explainSent(t, seek))?.['QUERY PLAN'][0]?.Plan;
      if (!seekPlan) throw new Error('missing inbound seek plan');
      expect(walk(seekPlan).map((node) => node['Index Name'])).toContain(
        'inbound_events_eligible_idx',
      );
      expect(walk(seekPlan).some((node) => node['Node Type']?.includes('Sort'))).toBe(false);
      expect(removed(seekPlan)).toBe(0);
      expect(seekPlan['Shared Hit Blocks']).toBeLessThan(2000);
    }
    await t.superuser.query(
      "update inbound_events set next_attempt_at=now()+interval '1 hour' where status='received'",
    );
    await t.superuser.query('vacuum analyze inbound_events');
    const waiting = (
      await plans(t, ({ inbound }) => {
        expect(inbound.result).toEqual([]);
      })
    ).inbound?.['QUERY PLAN'][0]?.Plan;
    if (benchmark) {
      if (!waiting) throw new Error('missing held inbound plan');
      expect(waiting['Actual Rows']).toBe(0);
      expect(waiting['Shared Hit Blocks']).toBeLessThan(100);
    }
  });
  it('explains a captured statement with its own parameters, literal dollars intact', async () => {
    // A `$n` inside a string literal or a dollar-quoted body is text, not a
    // parameter: splitting on it bound a value that was never sent.
    const explained = await explainSent(t, {
      text: `select $1::int as n, '$2 is text' as s, $$ $1 $$ as body`,
      values: [7],
    });
    expect(explained?.['QUERY PLAN'][0]?.Plan['Actual Rows']).toBe(1);
  });
});

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'recovery scan benchmark',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it('records three before/after plans after 100,000 terminal rows accumulate', async () => {
      const ws = await seed(t, 100000);
      await t.superuser.query(
        'drop index inbound_events_ready_idx; drop index inbound_events_eligible_idx; drop index outbound_publications_claimable_idx',
      );
      await t.superuser.query(
        'create index inbound_events_recovery_idx on inbound_events(received_at) where dispatched_at is null',
      );
      const results: unknown[] = [];
      const listeners = () => [t.pool.listenerCount('error'), t.pool.listenerCount('connect')];
      let stableListeners: number[] | undefined;
      for (let repeat = 0; repeat < 3; repeat++) {
        results.push({ version: 'before', ...(await plans(t)), drain: await drainPlan(t, ws) });
        // The first read installs the fixture's two capture handles. Subsequent
        // explanations must reuse them, regardless of the pool's other listeners.
        if (stableListeners === undefined) stableListeners = listeners();
        else expect(listeners()).toEqual(stableListeners);
      }
      await t.superuser.query(indexes.inbound);
      await t.superuser.query(indexes.outbound);
      await t.superuser.query('drop index inbound_events_recovery_idx');
      for (let repeat = 0; repeat < 3; repeat++) {
        results.push({ version: 'after', ...(await plans(t)), drain: await drainPlan(t, ws) });
        expect(listeners()).toEqual(stableListeners);
      }
      writeFileSync(
        join(tmpdir(), 'ocmgr-recovery-performance.json'),
        JSON.stringify(results, null, 2),
      );
    });
  },
);
