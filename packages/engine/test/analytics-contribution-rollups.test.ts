/**
 * The contribution rollups behind Home's charts (perf plan P10): what
 * `analytics.contribution_days` and `analytics.thread_firsts` answer while a
 * key is rolled up, dirty, or both, read directly rather than through the
 * shipped reports. Every key a write touches is dirty from the moment the
 * write commits until a refresh folds it, so there is no ingest-time cutoff
 * for a long transaction, a replayed repair or a late row to slip past.
 */
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import { NON_CONTRIBUTION_TYPES } from '../src/analytics-contribution.js';
import { DEFAULT_REPORT_SQL } from '../src/default-report-sql.js';
import { tagMember } from '../src/labels.js';
import { getMetric } from '../src/metrics/index.js';
import { METRIC_RECIPES } from '../src/metrics/recipes.js';
import { NON_POST_TYPES } from '../src/thread-activity.js';

describe.skipIf(databaseUrl() === null)('contribution rollups', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function seed() {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const identity = await seedIdentity(tx, connection);
      return { connection, identity };
    });
    return { ws, ...f };
  }
  const event = (
    f: { connection: string; identity: { id: string } },
    externalId: string,
    occurredAt: string,
    threadRef: string | null,
  ) => ({
    connectionId: f.connection,
    identityId: f.identity.id,
    externalId,
    type: 'message',
    occurredAt: new Date(occurredAt),
    threadRef,
  });
  const read = async (ws: string, query: string) =>
    (await t.db.analyst(ws, (tx) => tx.execute(sql.raw(query)))).rows;
  const threadId = (connection: string, ref: string) =>
    t.superuser
      .query<{ id: string }>("select md5($1 || ':' || $2) as id", [connection, ref])
      .then((r) => r.rows[0]?.id);
  /** Refresh, then require the rollups to equal a full recount and no key to be dirty. */
  async function refreshAndCheck(ws: string) {
    await t.db.tenant(ws, refreshAnalytics);
    const { rows } = await t.superuser.query(
      `select
        (select count(*) from (
          (select identity_id, day, contributions, first_at, last_at
             from analytics_private.contribution_days where workspace_id = $1
           except
           select identity_id, (occurred_at at time zone 'UTC')::date, count(*)::int,
             min(occurred_at), max(occurred_at) from activity_events
           where workspace_id = $1 and type <> all($2::text[]) group by 1, 2)
          union all
          (select identity_id, (occurred_at at time zone 'UTC')::date, count(*)::int,
             min(occurred_at), max(occurred_at) from activity_events
           where workspace_id = $1 and type <> all($2::text[]) group by 1, 2
           except
           select identity_id, day, contributions, first_at, last_at
             from analytics_private.contribution_days where workspace_id = $1)) d)::int as days,
        (select count(*) from (
          (select thread_id, identity_id, first_at, first_post_at
             from analytics_private.thread_firsts where workspace_id = $1
           except
           select md5(connection_id::text || ':' || thread_ref), identity_id, min(occurred_at),
             min(occurred_at) filter (where type <> all($3::text[]))
             from activity_events where workspace_id = $1 and thread_ref is not null group by 1, 2)
          union all
          (select md5(connection_id::text || ':' || thread_ref), identity_id, min(occurred_at),
             min(occurred_at) filter (where type <> all($3::text[]))
             from activity_events where workspace_id = $1 and thread_ref is not null group by 1, 2
           except
           select thread_id, identity_id, first_at, first_post_at
             from analytics_private.thread_firsts where workspace_id = $1)) d)::int as threads,
        (select count(*) from analytics_private.contribution_days_dirty
          where workspace_id = $1)::int as dirty_days,
        (select count(*) from analytics_private.thread_firsts_dirty
          where workspace_id = $1)::int as dirty_threads`,
      [ws, NON_CONTRIBUTION_TYPES, NON_POST_TYPES],
    );
    expect(rows[0]).toEqual({ days: 0, threads: 0, dirty_days: 0, dirty_threads: 0 });
  }

  it('agrees on conversation starts and replies before and after rollup refresh', async () => {
    const f = await seed();
    await t.db.tenant(f.ws, async (tx) => {
      const staff = await seedIdentity(tx, f.connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const team = { ...f, identity: staff };
      await tx
        .insert(schema.activityEvents)
        .values([
          { ...event(f, 'joined', '2026-08-01T00:00:00Z', 'mixed'), type: 'membership' },
          event(f, 'post', '2026-09-02T09:00:00Z', 'mixed'),
          { ...event(team, 'react', '2026-09-02T09:00:10Z', 'mixed'), type: 'reaction' },
          { ...event(team, 'opened', '2026-09-02T09:01:00Z', 'mixed'), type: 'thread_created' },
          event(team, 'reply', '2026-09-02T09:05:00Z', 'mixed'),
          { ...event(f, 'signup', '2026-09-02T10:00:00Z', 'event'), type: 'event_registered' },
          { ...event(team, 'checkin', '2026-09-02T10:05:00Z', 'event'), type: 'event_attended' },
          event(f, 'open', '2026-09-02T11:00:00Z', 'unanswered'),
          { ...event(team, 'liked', '2026-09-02T11:00:02Z', 'unanswered'), type: 'like' },
        ]);
    });
    const period = { start: '2026-09-01', end: '2026-09-03' };
    const expected = [{ known_threads: 2, answered_threads: 1, median_seconds: 300 }];
    for (const phase of ['dirty', 'refreshed']) {
      if (phase === 'refreshed') await refreshAndCheck(f.ws);
      expect((await getMetric(t.db, f.ws, { name: 'responsiveness', period })).rows, phase).toEqual(
        expected,
      );
      expect(
        (
          await runQuery(t.db, f.ws, {
            sql: METRIC_RECIPES.responsiveness,
            params: { 1: period.start, 2: period.end },
          })
        ).rows,
        phase,
      ).toEqual(expected);
      expect(
        await read(
          f.ws,
          "select first_at,first_post_at from analytics.thread_firsts where first_at < '2026-09-01'",
        ),
      ).toEqual([{ first_at: '2026-08-01 00:00:00+00', first_post_at: '2026-09-02 09:00:00+00' }]);
    }
  });

  it('keeps the database post predicate aligned with passive and non-conversation types', async () => {
    const { rows } = await t.superuser.query<{ body: string }>(
      "select pg_get_functiondef('analytics_private.is_thread_post(text)'::regprocedure) as body",
    );
    const excluded = [...(rows[0]?.body ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(excluded).toEqual(NON_POST_TYPES);
  });

  it('keeps one row per account and day, and per account and thread, rolled and live', async () => {
    const f = await seed();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.activityEvents)
        .values(event(f, 'morning', '2026-09-01T09:00:00Z', 'slack:C1:grain')),
    );
    await refreshAndCheck(f.ws);
    // A later row on the same day and thread, after the refresh.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.activityEvents)
        .values(event(f, 'noon', '2026-09-01T12:00:00Z', 'slack:C1:grain')),
    );
    for (const phase of ['dirty', 'refreshed']) {
      expect(
        await read(
          f.ws,
          "select contributions, first_at, last_at from analytics.contribution_days where day = '2026-09-01'",
        ),
        phase,
      ).toEqual([
        {
          contributions: 2,
          first_at: '2026-09-01 09:00:00+00',
          last_at: '2026-09-01 12:00:00+00',
        },
      ]);
      expect(await read(f.ws, 'select first_at from analytics.thread_firsts'), phase).toEqual([
        { first_at: '2026-09-01 09:00:00+00' },
      ]);
      // The thread started at 09:00: a later bound finds no first in it.
      expect(
        await read(
          f.ws,
          "select thread_id from analytics.thread_firsts where first_at >= '2026-09-01T11:00:00Z'",
        ),
        phase,
      ).toEqual([]);
      if (phase === 'dirty') await refreshAndCheck(f.ws);
    }
  });

  it('counts a thread_ref a replay repairs after a refresh, and drops the one it moved from', async () => {
    const f = await seed();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values(event(f, 'root', '2026-09-02T09:00:00Z', null)),
    );
    await refreshAndCheck(f.ws);
    const responsiveness = async () =>
      (
        await runQuery(
          t.db,
          f.ws,
          {
            sql: DEFAULT_REPORT_SQL.responsiveness,
            params: { 1: '2026-08-31', 2: '2026-09-07' },
          },
          { defaultReport: 'responsiveness' },
        )
      ).rows.map((r) => r.known_threads);
    expect(await read(f.ws, 'select thread_id from analytics.thread_firsts')).toEqual([]);
    expect(await responsiveness()).toEqual([0]);
    // What ingest's replay does: fill a null thread_ref, created_at unchanged.
    const repair = (from: string | null, to: string) =>
      t.db.tenant(f.ws, (tx) =>
        tx.execute(sql`update activity_events set thread_ref = ${to}
          where external_id = 'root' and thread_ref is not distinct from ${from}`),
      );
    await repair(null, 'slack:C1:first');
    const first = await threadId(f.connection, 'slack:C1:first');
    const second = await threadId(f.connection, 'slack:C1:second');
    for (const phase of ['dirty', 'refreshed']) {
      expect(await read(f.ws, 'select thread_id from analytics.thread_firsts'), phase).toEqual([
        { thread_id: first },
      ]);
      expect(await responsiveness(), phase).toEqual([1]);
      if (phase === 'dirty') await refreshAndCheck(f.ws);
    }
    // A move from one thread to another leaves no stale root behind.
    await repair('slack:C1:first', 'slack:C1:second');
    for (const phase of ['dirty', 'refreshed']) {
      expect(await read(f.ws, 'select thread_id from analytics.thread_firsts'), phase).toEqual([
        { thread_id: second },
      ]);
      expect(await responsiveness(), phase).toEqual([1]);
      if (phase === 'dirty') await refreshAndCheck(f.ws);
    }
  });

  it('counts a row whose transaction commits after a refresh that began later', async () => {
    const f = await seed();
    await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.activityEvents)
        .values(event(f, 'before', '2026-09-03T08:00:00Z', 'slack:C1:slow')),
    );
    await refreshAndCheck(f.ws);
    const slow = await t.superuser.connect();
    try {
      // The writer's transaction (and its created_at) starts well before the
      // refresh, and commits after it.
      await slow.query('begin');
      await slow.query(
        `insert into activity_events (workspace_id, connection_id, external_id, identity_id,
           type, occurred_at, thread_ref, created_at)
         values ($1, $2, 'slow', $3, 'message', '2026-09-03T10:00:00Z', 'slack:C1:slow',
           now() - interval '1 hour')`,
        [f.ws, f.connection, f.identity.id],
      );
      await t.db.tenant(f.ws, refreshAnalytics);
      await slow.query('commit');
    } finally {
      slow.release();
    }
    const days = () =>
      read(f.ws, "select contributions from analytics.contribution_days where day = '2026-09-03'");
    expect(await days()).toEqual([{ contributions: 2 }]);
    expect(await read(f.ws, 'select first_at from analytics.thread_firsts')).toEqual([
      { first_at: '2026-09-03 08:00:00+00' },
    ]);
    await refreshAndCheck(f.ws);
    expect(await days()).toEqual([{ contributions: 2 }]);
  });

  it('leaves other workspaces’ rollups to their own keys', async () => {
    const a = await seed();
    const b = await seed();
    for (const f of [a, b])
      await t.db.tenant(f.ws, (tx) =>
        tx
          .insert(schema.activityEvents)
          .values(event(f, 'own', '2026-09-04T09:00:00Z', 'slack:C1:own')),
      );
    await refreshAndCheck(a.ws);
    await refreshAndCheck(b.ws);
    for (const f of [a, b])
      expect(await read(f.ws, 'select contributions from analytics.contribution_days')).toEqual([
        { contributions: 1 },
      ]);
  });

  it('probes the dirty-key index per rolled row however large the dirty set is', async () => {
    // A backfill can leave far more dirty keys than the analyst's hash memory
    // holds (work_mem 16MB). A NOT IN set that big is planned as a plain
    // subplan rescanned for every rolled row, and an unfenced NOT EXISTS lets
    // the dirty table's statistics pick a scan per row. Either way a Home chart
    // goes quadratic, so the exclusion must stay an index probe.
    const own = await freshDatabase();
    try {
      const ws = await seedWorkspace(own.system);
      await own.superuser.query(
        `insert into analytics_private.contribution_days_dirty (workspace_id, identity_id, day)
           select $1, gen_random_uuid(), date '2026-01-01' + (g % 365)
           from generate_series(1, 1000000) g;
         insert into analytics_private.thread_firsts_dirty (workspace_id, connection_id, thread_ref, thread_id)
           select $1, gen_random_uuid(), 'r' || g, md5(g::text)
           from generate_series(1, 1000000) g`.replace(/\$1/g, `'${ws}'`),
      );
      await own.superuser.query(
        'analyze analytics_private.contribution_days_dirty, analytics_private.thread_firsts_dirty',
      );
      type PlanNode = {
        'Node Type': string;
        'Relation Name'?: string;
        'Parent Relationship'?: string;
        Plans?: PlanNode[];
      };
      // Every scan of a dirty table reached through a SubPlan: the exclusion.
      const probes = (node: PlanNode, inSubplan = false, out: PlanNode[] = []) => {
        const sub = inSubplan || node['Parent Relationship'] === 'SubPlan';
        if (sub && node['Relation Name']?.endsWith('_dirty')) out.push(node);
        if (sub && /Materialize|Hash/.test(node['Node Type'])) out.push(node);
        for (const child of node.Plans ?? []) probes(child, sub, out);
        return out;
      };
      for (const view of ['contribution_days', 'thread_firsts']) {
        const plan = await own.db.analyst(ws, (tx) =>
          tx.execute(sql.raw(`explain (format json) select count(*) from analytics.${view}`)),
        );
        const root = (plan.rows[0] as { 'QUERY PLAN': [{ Plan: PlanNode }] })['QUERY PLAN'][0].Plan;
        const found = probes(root).map((n) => n['Node Type']);
        expect(found.length, view).toBeGreaterThan(0);
        for (const type of found) expect(type, view).toMatch(/^Index (Only )?Scan$/);
      }
    } finally {
      await own.close();
    }
  });
});
