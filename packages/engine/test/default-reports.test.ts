import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { schema, type TenantDb, type TenantTx, unnestRows } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate } from '../../../fixtures/src/generate.js';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import { boundQuery } from '../src/analytics-guard.js';
import {
  createReport,
  deleteReport,
  listReports,
  runReport,
  updateReport,
} from '../src/analytics-reports.js';
import {
  FIRST_SHARED_HOME_REPORTS,
  LATERAL_START_HOME_REPORTS,
  LIVE_ACTIVITY_HOME_REPORTS,
  MONTH_START_HOME_REPORTS,
  PRE_SHARED_HOME_REPORTS,
  UNBOUNDED_START_HOME_REPORTS,
  VERBOSE_HOME_DESCRIPTIONS,
} from '../src/default-report-versions.js';
import {
  DEFAULT_REPORTS,
  initializeWorkspace,
  restoreDefaultReports,
} from '../src/default-reports.js';
import { mergeMembers } from '../src/merge-members.js';
import { getMetric } from '../src/metrics/index.js';
import { metricQuery } from '../src/metrics/query.js';
import { redactMember } from '../src/redact.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface PlanNode {
  'Relation Name'?: string;
  'Actual Loops': number;
  'Actual Rows': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}
const planNodes = (p: PlanNode): PlanNode[] => [p, ...(p.Plans ?? []).flatMap(planNodes)];

/** Candidate scan is one-sided; only the probe's threads are window-bounded. */
async function threadFirstReadAllowance(t: TestDatabase, ws: string, lo: string, hi: string) {
  const { rows } = await t.superuser.query<{ candidates: number; probes: number }>(
    `with w as (
       select distinct thread_id from analytics_private.thread_firsts
       where workspace_id = $1 and first_post_at >= $2 and first_post_at < $3
       union
       -- A dirty thread may gain an in-window first absent from its stored rows.
       select thread_id from analytics_private.thread_firsts_dirty where workspace_id = $1
     )
     select
       (select count(*)::int from analytics_private.thread_firsts
         where workspace_id = $1 and first_post_at >= $2) as candidates,
       (select count(*)::int from analytics_private.thread_firsts
         where workspace_id = $1 and thread_id in (select thread_id from w)) as probes`,
    [ws, lo, hi],
  );
  const counts = rows[0];
  if (!counts) throw new Error('missing rollup read allowance');
  return counts;
}
const threadFirstRowsRead = (plan: PlanNode) =>
  planNodes(plan)
    .filter((n) => n['Relation Name'] === 'thread_firsts')
    .reduce(
      (sum, n) => sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
      0,
    );

describe.skipIf(databaseUrl() === null)('default reports lifecycle', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('seeds six and three pins in workspace creation, preserving edited and removed keys', async () => {
    const ws = await seedWorkspace(t.system, randomUUID(), 'Defaults', initializeWorkspace);
    await t.db.tenant(ws, async (tx) => {
      const reports = (await listReports(tx)).reports;
      expect(reports).toHaveLength(6);
      expect(reports.filter((r) => r.pinned)).toHaveLength(3);
      const first = reports[0];
      const second = reports[1];
      if (!first || !second) throw new Error('No seeded reports');
      await updateReport(tx, { id: first.id, name: 'My version', pinned: false }, { type: 'user' });
      await deleteReport(tx, second.id, { type: 'user' });
      const restored = await restoreDefaultReports(tx);
      expect(restored.added).toEqual([]);
      expect(restored).toMatchObject({
        dryRun: false,
        message: 'Nothing was missing.',
        reports: { [first.default_key ?? '']: { id: first.id, name: 'My version' } },
      });
      expect(restored.kept).toHaveLength(5);
      expect(restored.removed).toEqual([second.default_key]);
      expect((await listReports(tx)).reports.find((r) => r.id === first.id)?.name).toBe(
        'My version',
      );
    });
  });
  it('rejects empty or reversed effective periods across all six Home reports', async () => {
    const ws = await seedWorkspace(t.system, randomUUID(), 'Periods', initializeWorkspace);
    const { reports } = await t.db.tenant(ws, (tx) => listReports(tx));
    expect(reports).toHaveLength(DEFAULT_REPORTS.length);
    for (const { id, default_key } of reports) {
      for (const params of [
        { 1: '2024-02-14', 2: '2024-02-14' },
        { 1: '2024-02-15', 2: '2024-02-14' },
        { 1: '', 2: '2000-01-01' },
        { 1: 'tomorrow', 2: null },
      ]) {
        await expect(runReport(t.db, ws, { id, params }), default_key ?? id).rejects.toMatchObject({
          code: 'USAGE',
          message: expect.stringMatching(/start.*before.*end/i),
        });
      }
    }
  });
  it('rounds both Home bounds up without changing the saved timestamps', async () => {
    const ws = await seedWorkspace(t.system, randomUUID(), 'Precision', initializeWorkspace);
    const tick = '2024-02-29T12:01:17Z';
    const after = '2024-02-29T13:01:17.0000001+01:00';
    const saved = { 1: '2024-02-29', 2: after };
    const { id } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: randomUUID(),
        type: 'message',
        occurredAt: new Date(tick),
      });
      const weekly = (await listReports(tx)).reports.find((r) => r.default_key === 'active-weekly');
      if (!weekly) throw new Error('missing weekly report');
      return updateReport(tx, { id: weekly.id, params: saved }, { type: 'user' });
    });
    const run = (params: Record<string, string>) => runReport(t.db, ws, { id, params });
    expect((await run({})).rows).toMatchObject([{ members: 1 }]);
    expect((await run({ 2: tick })).rows).toMatchObject([{ members: 0 }]);
    expect((await run({ 1: tick })).rows).toMatchObject([{ members: 1 }]);
    const quiet = await run({ 1: after, 2: '2024-03-01' });
    expect(quiet.rows).toMatchObject([{ members: 0 }]);
    expect(quiet.report.params).toEqual(saved);
    await expect(run({ 2: '2024-02-29T01:00:00+01:00' })).rejects.toMatchObject({ code: 'USAGE' });
    // Rounding crosses midnight. There is no representable timestamp in this window.
    await expect(run({ 1: '2024-02-29T23:59:59.9999991Z', 2: '2024-03-01' })).rejects.toMatchObject(
      { code: 'USAGE', message: expect.stringMatching(/start.*before.*end/i) },
    );
    expect((await run({ 1: 'yesterday', 2: 'today' })).rows).toHaveLength(1);
  });
  it('leaves the ordering and precision of edited Home SQL parameters to Postgres', async () => {
    const ws = await seedWorkspace(t.system, randomUUID(), 'Edited', initializeWorkspace);
    const { id } = await t.db.tenant(ws, async (tx) => {
      const weekly = (await listReports(tx)).reports.find((r) => r.default_key === 'active-weekly');
      if (!weekly) throw new Error('missing weekly report');
      return updateReport(
        tx,
        {
          id: weekly.id,
          chart: null,
          sql: 'select $1::timestamptz = $2::timestamptz as same',
          params: { 1: '2024-02-29T12:01:17.0000001Z', 2: '2024-02-29T12:01:17Z' },
        },
        { type: 'user' },
      );
    });
    expect((await runReport(t.db, ws, { id })).rows).toEqual([{ same: true }]);
  });
  it('keeps whole boundary cohorts and widens to historical cohorts only when requested', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({ kind: 'github', name: 'Cohorts' })
        .returning();
      if (!connection) throw new Error('missing connection');
      for (const [name, first, active] of [
        ['older', '2026-01-01', true],
        ['boundary', '2026-08-01', true],
        ['inactive', '2026-08-01', false],
        ['later', '2026-08-20', false],
      ] as const) {
        const [member] = await tx
          .insert(schema.members)
          .values({ createdAt: new Date(first) })
          .returning();
        if (!member) throw new Error('missing member');
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: connection.id,
            memberId: member.id,
            sourceKind: 'github',
            externalId: name,
            firstSeen: new Date(first),
          })
          .returning();
        if (!identity) throw new Error('missing identity');
        if (active)
          await tx.insert(schema.activityEvents).values({
            connectionId: connection.id,
            identityId: identity.id,
            externalId: name,
            type: 'pr',
            occurredAt: new Date('2026-08-21'),
          });
      }
    });
    const report = DEFAULT_REPORTS.find((r) => r.key === 'retention-cohorts');
    if (!report) throw new Error('missing retention');
    const result = await runQuery(t.db, ws, {
      sql: report.sql,
      params: { 1: '2026-08-15', 2: '2026-10-01' },
    });
    expect(
      result.rows.map((r) => ({ ...r, retained_percent: Number(r.retained_percent) })),
    ).toEqual([
      {
        cohort: '2026-08-01',
        month_number: 0,
        cohort_members: 3,
        active_members: 1,
        retained_percent: 33.3,
      },
      {
        cohort: '2026-08-01',
        month_number: 1,
        cohort_members: 3,
        active_members: 0,
        retained_percent: 0,
      },
    ]);
    const all = await getMetric(t.db, ws, {
      name: 'retention',
      cohort_range: 'all',
      period: { start: '2026-08-15', end: '2026-10-01' },
    });
    expect(all.rows).toHaveLength(4);
    expect(all.rows.filter((r) => r.cohort === '2026-01-01')).toHaveLength(2);
    const partialEnd = await getMetric(t.db, ws, {
      name: 'retention',
      period: { start: '2026-08-15', end: '2026-08-19' },
    });
    expect(partialEnd.rows[0]).toMatchObject({
      cohort: '2026-08-01',
      cohort_members: 3,
      active_members: 0,
    });
  });
  it('gives the shipped budget to the seeded default only: a createReport copy keeps the ceiling', async () => {
    const ws = await seedWorkspace(t.system, randomUUID(), 'Budget', initializeWorkspace);
    // At 70k members every shipped default is estimated well past 100,000; this
    // workspace is empty, so report each plan at a million and run it for real.
    const large: TenantDb = Object.assign(Object.create(t.db) as TenantDb, {
      analyst: <T>(id: string, fn: (tx: TenantTx) => Promise<T>) =>
        t.db.analyst(id, (tx) =>
          fn(
            new Proxy(tx, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (prop !== 'execute')
                  return typeof value === 'function' ? value.bind(target) : value;
                return async (query: Parameters<TenantTx['execute']>[0]) => {
                  const result = await target.execute(query);
                  const plan = (
                    result.rows[0] as { 'QUERY PLAN'?: { Plan: { 'Total Cost': number } }[] }
                  )?.['QUERY PLAN']?.[0]?.Plan;
                  if (plan) plan['Total Cost'] = Math.max(plan['Total Cost'], 1_000_000);
                  return result;
                };
              },
            }),
          ),
        ),
    });
    const seeded = await t.db.tenant(ws, async (tx) => (await listReports(tx)).reports);
    expect(seeded).toHaveLength(DEFAULT_REPORTS.length);
    for (const report of DEFAULT_REPORTS) {
      const own = seeded.find((r) => r.default_key === report.key);
      if (!own) throw new Error(`missing seeded ${report.key}`);
      expect((await runReport(large, ws, { id: own.id })).columns.map((c) => c.name)).toEqual(
        report.columns,
      );
      const { key: _key, columns: _columns, ...definition } = report;
      if (report.key === 'responsiveness') {
        await expect(
          t.db.tenant(ws, (tx) =>
            createReport(tx, { ...definition, name: 'Copy', pinned: false }, { type: 'user' }),
          ),
        ).rejects.toMatchObject({ code: 'USAGE' });
        await expect(
          t.db.tenant(ws, (tx) =>
            updateReport(tx, { id: own.id, sql: `${report.sql} ` }, { type: 'user' }),
          ),
        ).rejects.toMatchObject({ code: 'USAGE' });
        // Metadata and bounds may change while the seeded SQL remains exact.
        await t.db.tenant(ws, (tx) =>
          updateReport(
            tx,
            { id: own.id, name: 'My responsiveness', params: { 1: '2026-09-07', 2: '2026-09-14' } },
            { type: 'user' },
          ),
        );
        expect(
          (await runReport(large, ws, { id: own.id, params: { 2: '2026-09-21' } })).rows,
        ).toHaveLength(2);
        continue;
      }
      const copy = await t.db.tenant(ws, (tx) =>
        createReport(
          tx,
          { ...definition, name: `Copy of ${report.name}`, pinned: false },
          { type: 'user' },
        ),
      );
      expect(copy.default_key).toBeNull();
      expect(copy.sql).toBe(own.sql);
      await expect(runReport(large, ws, { id: copy.id }), report.key).rejects.toThrow(
        /Estimated query cost exceeds 100,000/,
      );
      // An edit to the seeded default itself loses the budget too.
      await t.db.tenant(ws, (tx) =>
        updateReport(tx, { id: own.id, sql: `${report.sql}\n` }, { type: 'user' }),
      );
      await expect(runReport(large, ws, { id: own.id }), report.key).rejects.toThrow(
        /Estimated query cost exceeds 100,000/,
      );
    }
  });
  it('adds missing keys only, dry runs do not write, and creation rolls back with its initializer', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      expect((await restoreDefaultReports(tx, { dry_run: true })).added).toHaveLength(6);
      expect((await listReports(tx)).reports).toHaveLength(0);
      // A previous release may have seeded only one key.
      const definition = DEFAULT_REPORTS[0];
      if (!definition) throw new Error('No defaults');
      const { key, columns: _columns, ...input } = definition;
      const first = await createReport(tx, input, { type: 'system' });
      await tx
        .update(schema.reports)
        .set({ defaultKey: key })
        .where(eq(schema.reports.id, first.id));
      const all = await restoreDefaultReports(tx);
      expect(all.added).toHaveLength(5);
      expect(all.kept).toEqual([key]);
      expect((await restoreDefaultReports(tx)).kept).toHaveLength(6);
    });
    const id = randomUUID();
    await expect(
      seedWorkspace(t.system, id, 'Rollback', async (db, ws) => {
        await initializeWorkspace(db, ws);
        throw new Error('rollback proof');
      }),
    ).rejects.toThrow('rollback proof');
    expect(
      await t.system.select().from(schema.workspaces).where(eq(schema.workspaces.slug, id)),
    ).toEqual([]);
  });
});

describe.skipIf(databaseUrl() === null)(
  'active members, weekly, fills quiet weeks through the shared metric',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => t?.close());
    it('returns every week, including zero-count weeks and long windows', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const [connection] = await tx
          .insert(schema.connections)
          .values({ kind: 'github', name: 'gh' })
          .returning();
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!connection || !member) throw new Error('seed');
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            memberId: member.id,
            connectionId: connection.id,
            sourceKind: 'github',
            externalId: 'ada',
          })
          .returning();
        if (!identity) throw new Error('seed');
        // Mondays 7 and 28 September 2026 hold contributions; the two weeks between do not.
        await tx.insert(schema.activityEvents).values(
          ['2026-09-08T10:00:00Z', '2026-09-29T10:00:00Z'].map((at, n) => ({
            identityId: identity.id,
            connectionId: connection.id,
            externalId: `pr-${n}`,
            type: 'pr',
            occurredAt: new Date(at),
          })),
        );
      });
      const report = DEFAULT_REPORTS.find((r) => r.key === 'active-weekly');
      if (!report) throw new Error('No weekly report');
      const run = (params: Record<string, string>) =>
        runQuery(t.db, ws, { sql: report.sql, params });
      const weeks = await run({ '1': '2026-09-07T00:00:00Z', '2': '2026-10-05T00:00:00Z' });
      expect(weeks.columns.map((c) => c.name)).toEqual(report.columns);
      expect(weeks.rows.map((r) => [String(r.week).slice(0, 10), r.members])).toEqual([
        ['2026-09-07', 1],
        ['2026-09-14', 0],
        ['2026-09-21', 0],
        ['2026-09-28', 1],
      ]);
      // A longer window still keeps every counted week.
      const long = await run({ '1': '2024-01-01T00:00:00Z', '2': '2026-10-05T00:00:00Z' });
      expect(long.rows.filter((r) => r.members === 1)).toHaveLength(2);
      expect(long.rows).toHaveLength(144);
    });
  },
);

describe.skipIf(databaseUrl() === null)('restore moves untouched old defaults forward', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it.each([
    ...Object.entries(PRE_SHARED_HOME_REPORTS),
    ...Object.entries(FIRST_SHARED_HOME_REPORTS),
    ...Object.entries(MONTH_START_HOME_REPORTS),
    // The live-activity SQL every workspace stored before the rollups (P10).
    ...Object.entries(LIVE_ACTIVITY_HOME_REPORTS),
    // The rollup SQL that aggregated every thread's start (P10, before 2026-12-07).
    ...Object.entries(UNBOUNDED_START_HOME_REPORTS),
    ...Object.entries(LATERAL_START_HOME_REPORTS),
    ...Object.entries(VERBOSE_HOME_DESCRIPTIONS).map(([key, description]) => {
      const current = DEFAULT_REPORTS.find((r) => r.key === key);
      if (!current) throw new Error('missing default');
      return [key, [{ sql: current.sql, description }]] as const;
    }),
  ])(
    'upgrades untouched %s defaults on restore, preserving customized presentation and bounds',
    async (key, versions) => {
      const old = versions[0];
      const current = DEFAULT_REPORTS.find((r) => r.key === key);
      if (!old || !current) throw new Error('missing version');
      const ws = await seedWorkspace(
        t.system,
        randomUUID(),
        'Old shared defaults',
        initializeWorkspace,
      );
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.reports)
          .set({
            sql: old.sql,
            description: old.description,
            name: 'Mine',
            pinned: false,
            params: { 1: '2026-08-15', 2: '2026-10-01' },
            chart: { ...current.chart, title: 'My chart' },
          })
          .where(eq(schema.reports.defaultKey, key));
        const read = async () => (await listReports(tx)).reports.find((r) => r.default_key === key);
        const before = await read();
        expect((await restoreDefaultReports(tx, { dry_run: true })).updated).toEqual([key]);
        expect(await read()).toEqual(before);
        expect((await restoreDefaultReports(tx)).updated).toEqual([key]);
        expect(await read()).toEqual({
          ...before,
          sql: current.sql,
          description: current.description,
        });
        expect((await restoreDefaultReports(tx)).updated).toEqual([]);
        await tx
          .update(schema.reports)
          .set({ sql: old.sql, description: 'My explanation' })
          .where(eq(schema.reports.defaultKey, key));
        await restoreDefaultReports(tx);
        expect((await read())?.description).toBe('My explanation');
        await tx
          .update(schema.reports)
          .set({ sql: `${old.sql} `, description: old.description })
          .where(eq(schema.reports.defaultKey, key));
        expect((await restoreDefaultReports(tx)).updated).toEqual([]);
        const row = await read();
        if (!row) throw new Error('missing saved report');
        await tx.update(schema.reports).set({ sql: old.sql }).where(eq(schema.reports.id, row.id));
        await deleteReport(tx, row.id, { type: 'user' });
        const restored = await restoreDefaultReports(tx);
        expect(restored.removed).toContain(key);
        expect(restored.updated).toEqual([]);
      });
    },
  );
  it('updates a weekly report still on the shipped pre-zero-fill SQL, and nothing edited', async () => {
    const old = `with bounds as (select coalesce($1::timestamptz, now() - interval '12 weeks') as lo, coalesce($2::timestamptz, now()) as hi)
select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members
from analytics.activity cross join bounds
where not is_team and is_contribution and occurred_at >= lo and occurred_at < hi group by 1 order by 1`;
    const ws = await seedWorkspace(t.system, randomUUID(), 'Old', initializeWorkspace);
    const weekly = DEFAULT_REPORTS.find((r) => r.key === 'active-weekly');
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.reports)
        .set({ sql: old, name: 'Weekly (mine)' })
        .where(eq(schema.reports.defaultKey, 'active-weekly'));
      const before = (await listReports(tx)).reports.find((r) => r.default_key === 'active-weekly');
      expect((await restoreDefaultReports(tx, { dry_run: true })).updated).toEqual([
        'active-weekly',
      ]);
      const restored = await restoreDefaultReports(tx);
      expect(restored.updated).toEqual(['active-weekly']);
      expect(restored.added).toEqual([]);
      expect(restored).toMatchObject({
        dryRun: false,
        message: 'Added 0 default reports; updated 1.',
      });
      const after = (await listReports(tx)).reports.find((r) => r.default_key === 'active-weekly');
      expect(after?.sql).toBe(weekly?.sql);
      // Its name, pin and place on Home are the workspace's.
      expect(after).toMatchObject({ name: 'Weekly (mine)', pinned: true });
      expect(after?.updated_at).toBe(before?.updated_at);
      // An edited SQL is never replaced.
      await tx
        .update(schema.reports)
        .set({ sql: `${old} ` })
        .where(eq(schema.reports.defaultKey, 'active-weekly'));
      expect((await restoreDefaultReports(tx)).updated).toEqual([]);
    });
  });
});

describe.skipIf(databaseUrl() === null)('restore with Home nearly full', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('adds every missing default, unpinned where a pin would be a seventh, and says which', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // Five of the customer's own pins: room for one more on Home.
      const template = DEFAULT_REPORTS.find((d) => !d.pinned);
      if (!template) throw new Error('No unpinned default');
      const { key: _key, columns: _columns, ...input } = template;
      for (let i = 0; i < 5; i++)
        await createReport(tx, { ...input, name: `Mine ${i}`, pinned: true }, { type: 'user' });
      const pinnedDefaults = DEFAULT_REPORTS.filter((d) => d.pinned).map((d) => d.key);
      expect(pinnedDefaults.length).toBeGreaterThan(1);

      // The dry run answers what the real one will do, and writes nothing.
      const dry = await restoreDefaultReports(tx, { dry_run: true });
      expect(dry.added).toHaveLength(DEFAULT_REPORTS.length);
      expect(dry.unpinned).toEqual(pinnedDefaults.slice(1));
      expect((await listReports(tx)).reports).toHaveLength(5);

      const restored = await restoreDefaultReports(tx);
      expect(restored.added).toEqual(DEFAULT_REPORTS.map((d) => d.key));
      expect(restored.unpinned).toEqual(pinnedDefaults.slice(1));
      const reports = (await listReports(tx)).reports;
      expect(reports.filter((r) => r.pinned)).toHaveLength(6);
      // Nobody else's pin moved to make room.
      expect(reports.filter((r) => r.name.startsWith('Mine ') && r.pinned)).toHaveLength(5);
      const byKey = new Map(reports.map((r) => [r.default_key, r]));
      expect(byKey.get(pinnedDefaults[0] ?? null)?.pinned).toBe(true);
      for (const key of pinnedDefaults.slice(1)) expect(byKey.get(key)?.pinned).toBe(false);
    });
  });
});

describe.skipIf(databaseUrl() === null)('responsiveness earlier-start oracle', () => {
  const lo = '2026-09-07T00:00:00Z';
  const hi = '2026-09-14T00:00:00Z';
  const before = '2026-09-06T23:59:59Z';
  const inside = '2026-09-08T12:00:00Z';
  const cases = [
    { name: 'earlier staff', a: before, b: inside, known: 1, change: 'staff' },
    { name: 'reply tied with start', a: lo, b: lo, known: 1, reply: 'tie' },
    { name: 'reply exactly at hi', a: lo, b: inside, known: 1, reply: 'hi' },
    { name: 'different earlier member', a: before, b: inside, known: 0 },
    { name: 'tied firsts before lo', a: before, b: before, known: 0 },
    { name: 'tied firsts inside the window', a: inside, b: inside, known: 1 },
    { name: 'first exactly at lo', a: lo, b: inside, known: 1 },
    { name: 'tied firsts exactly at lo', a: lo, b: lo, known: 1 },
    { name: 'tied firsts exactly at hi', a: hi, b: hi, known: 0 },
    { name: 'earlier author merged into B', a: before, b: inside, known: 0, change: 'merge' },
    { name: 'earlier author is a bot', a: before, b: inside, known: 1, change: 'bot' },
    { name: 'earlier author erased', a: before, b: inside, known: 1, change: 'erase' },
    {
      name: 'earlier author tombstoned on a live holder',
      a: before,
      b: inside,
      known: 1,
      change: 'twin',
    },
  ] as const;

  it.each(cases)(
    '$name, dirty and clean, matches both previous reports and live activity',
    async (c) => {
      const t = await freshDatabase();
      try {
        const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
        const old = LATERAL_START_HOME_REPORTS.responsiveness[0];
        if (!report || !old) throw new Error('missing responsiveness');
        const ws = await seedWorkspace(t.system);
        const f = await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          const a = await seedIdentity(tx, connection, {
            externalId: 'earlier',
            memberCreatedAt: new Date('2026-01-02'),
          });
          // Equal activity counts make the older B the deterministic merge survivor.
          const b = await seedIdentity(tx, connection, {
            externalId: 'later',
            memberCreatedAt: new Date('2026-01-01'),
          });
          const staff = await seedIdentity(tx, connection, { externalId: 'staff' });
          const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
          if (!team) throw new Error('missing team');
          await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: team.id });
          const event = (identityId: string, externalId: string, at: Date) => ({
            connectionId: connection,
            identityId,
            externalId,
            type: 'message',
            occurredAt: at,
            threadRef: 'oracle-thread',
          });
          if ('change' in c && c.change === 'staff')
            await tx.insert(schema.memberTags).values({ memberId: a.memberId, tagId: team.id });
          const replyAt = new Date(
            'reply' in c
              ? c.reply === 'hi'
                ? hi
                : c.a
              : Math.max(Date.parse(c.a), Date.parse(c.b)) + 3_600_000,
          );
          await tx
            .insert(schema.activityEvents)
            .values([
              event(b.id, 'b-first', new Date(c.b)),
              event(staff.id, 'staff-reply', replyAt),
            ]);
          return { connection, a, b, event, replyAt };
        });
        // Persist B and the reply, then late-ingest A: the existing thread must be
        // recounted whole, and the earlier-start probe must also see the live A.
        await t.db.tenant(ws, refreshAnalytics);
        await t.db.tenant(ws, (tx) =>
          tx.insert(schema.activityEvents).values(f.event(f.a.id, 'a-first', new Date(c.a))),
        );
        const change = 'change' in c ? c.change : undefined;
        if (change === 'merge' || change === 'twin') {
          await t.db.tenant(ws, async (tx) => {
            await mergeMembers(tx, {
              memberId: f.a.memberId,
              otherMemberId: f.b.memberId,
              reason: 'Earlier thread author reassigned after refresh',
            });
            expect(await memberOf(tx, f.a.id)).toBe(f.b.memberId);
          });
        }
        if (change === 'bot') {
          await t.db.tenant(ws, (tx) =>
            tx.insert(schema.nonPersonAccounts).values({
              connectionId: f.connection,
              externalId: 'earlier',
              evidence: 'bot',
              evidenceAt: new Date(inside),
              classifiedAt: new Date(inside),
            }),
          );
        }
        if (change === 'erase' || change === 'twin') {
          const erased =
            change === 'erase'
              ? f.a
              : await t.db.tenant(ws, async (tx) =>
                  seedIdentity(tx, await seedConnection(tx), { externalId: 'earlier' }),
                );
          await redactMember(t.db, ws, {
            memberId: erased.memberId,
            reason: 'Earlier thread author erased after refresh',
          });
          if (change === 'twin') {
            // The earlier account is still on B, who must remain visible. Only
            // the twin tombstone excludes A's first, not erasure of its holder.
            const members = await runQuery(t.db, ws, {
              sql: 'select member_id from analytics.members',
            });
            expect(members.rows.map((r) => r.member_id)).toContain(f.b.memberId);
          }
        }
        for (const phase of ['dirty', 'clean']) {
          if (phase === 'clean') await t.db.tenant(ws, refreshAnalytics);
          const state = await t.superuser.query(
            `select
          (select count(*)::int from analytics_private.thread_firsts_dirty
            where workspace_id = $1) as dirty,
          (select count(*)::int from analytics_private.thread_firsts
            where workspace_id = $1) as rolled`,
            [ws],
          );
          expect(state.rows[0].dirty, phase).toBe(phase === 'dirty' ? 1 : 0);
          expect(state.rows[0].rolled, phase).toBe(phase === 'dirty' ? 2 : 3);
          const params = { 1: lo, 2: hi };
          const current = await runQuery(
            t.db,
            ws,
            { sql: report.sql, params },
            { defaultReport: report.key },
          );
          for (const team of [false, true]) {
            const metric = await getMetric(t.db, ws, {
              name: 'responsiveness',
              grain: 'week',
              period: { start: lo.slice(0, 10), end: hi.slice(0, 10) },
              team,
            });
            const rows = metric.rows.map(({ period, median_seconds, ...rest }) => ({
              ...rest,
              week: period,
              median_hours: median_seconds === null ? null : Number(median_seconds) / 3600,
            }));
            if (!team) expect(rows, phase).toEqual(current.rows);
            for (const version of [
              old,
              UNBOUNDED_START_HOME_REPORTS.responsiveness[0],
              LIVE_ACTIVITY_HOME_REPORTS.responsiveness[0],
            ]) {
              if (!version) throw new Error('missing oracle');
              const text = team
                ? version.sql.replace(/not (?:[a-z]+\.)?is_team\b/g, 'true')
                : version.sql;
              const oracle = await runQuery(t.db, ws, {
                sql: text,
                params,
                include_non_persons: team,
              });
              expect(rows, `${phase} team=${team}`).toEqual(oracle.rows);
              expect(current.columns).toEqual(oracle.columns);
            }
            const excluded =
              change === 'erase' ||
              change === 'twin' ||
              (!team && (change === 'bot' || change === 'staff'));
            const start = excluded ? c.b : c.a;
            const known = team && (change === 'bot' || change === 'staff') ? 0 : c.known;
            const answered =
              known &&
              f.replyAt.getTime() > Date.parse(start) &&
              f.replyAt.getTime() < Date.parse(hi)
                ? 1
                : 0;
            expect(rows, `${phase} team=${team}`).toEqual([
              {
                week: '2026-09-07',
                known_threads: known,
                answered_threads: answered,
                median_hours: answered
                  ? (f.replyAt.getTime() - Date.parse(start)) / 3_600_000
                  : null,
              },
            ]);
          }
        }
      } finally {
        await t.close();
      }
    },
  );
});

describe.skipIf(databaseUrl() === null)('six reports on the 20k spike fixture', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const fixture = generate({ humans: 20000, seed: 7, noise: 'medium' });
    const humans = [...new Set(fixture.truth.values())];
    const memberIds = new Map(humans.map((h) => [h, randomUUID()]));
    const connections = new Map(fixture.identities.map((i) => [i.connectionId, randomUUID()]));
    const ids = new Map(
      fixture.identities.map((i) => [`${i.connectionId}/${i.externalId}`, randomUUID()]),
    );
    const seen = new Map<string, string>();
    for (const i of fixture.identities) {
      const h = fixture.truth.get(i.id) as string;
      if (i.firstSeen && (!seen.has(h) || i.firstSeen < (seen.get(h) ?? '')))
        seen.set(h, i.firstSeen);
    }
    await t.db.tenant(ws, async (tx) => {
      const kinds = new Map(fixture.identities.map((i) => [i.connectionId, i.sourceKind]));
      await tx.insert(schema.connections).values(
        [...connections].map(([id, uuid]) => ({
          id: uuid,
          kind: kinds.get(id) as (typeof schema.SOURCE_KINDS)[number],
          name: id,
        })),
      );
      // Keep the full spike fixture and all tenant triggers, with one bind
      // per column instead of building a query node for each cell.
      const batch = 1000;
      for (let n = 0; n < humans.length; n += batch)
        await tx.execute(sql`insert into members(id, created_at)
          select * from ${unnestRows(humans.slice(n, n + batch), [
            ['id', 'uuid', (h) => memberIds.get(h) as string],
            ['created_at', 'timestamptz', (h) => seen.get(h) ?? '2026-08-01T00:00:00Z'],
          ])}`);
      for (let n = 0; n < fixture.identities.length; n += batch)
        await tx.execute(sql`insert into identities(id,member_id,connection_id,source_kind,external_id,first_seen)
          select id,member_id,connection_id,kind::source_kind,external_id,first_seen
          from ${unnestRows(fixture.identities.slice(n, n + batch), [
            ['id', 'uuid', (i) => ids.get(`${i.connectionId}/${i.externalId}`) as string],
            [
              'member_id',
              'uuid',
              (i) => memberIds.get(fixture.truth.get(i.id) as string) as string,
            ],
            ['connection_id', 'uuid', (i) => connections.get(i.connectionId) as string],
            ['kind', 'text', (i) => i.sourceKind],
            ['external_id', 'text', (i) => i.externalId],
            ['first_seen', 'timestamptz', (i) => i.firstSeen ?? null],
          ])}`);
      for (let n = 0; n < fixture.activity.length; n += batch)
        await tx.execute(sql`insert into activity_events(identity_id,connection_id,external_id,type,occurred_at,thread_ref)
          select * from ${unnestRows(fixture.activity.slice(n, n + batch), [
            [
              'identity_id',
              'uuid',
              (a) => ids.get(`${a.connectionId}/${a.identityExternalId}`) as string,
            ],
            ['connection_id', 'uuid', (a) => connections.get(a.connectionId) as string],
            ['external_id', 'text', (a) => a.externalId],
            ['type', 'text', (a) => a.type],
            ['occurred_at', 'timestamptz', (a) => a.occurredAt],
            [
              'thread_ref',
              'text',
              (a) => String((a.payload as Record<string, unknown>).thread_ref),
            ],
          ])}`);
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!team) throw new Error('Missing team');
      const staff = humans.filter((_h, n) => n % 7 === 0);
      for (let n = 0; n < staff.length; n += 500)
        await tx
          .insert(schema.memberTags)
          .values(
            staff
              .slice(n, n + 500)
              .map((h) => ({ memberId: memberIds.get(h) as string, tagId: team.id })),
          );
      // The fixture's threads have one author each; answer some, so
      // responsiveness has medians to agree on.
      const staffIds = staff
        .slice(0, 50)
        .flatMap((h) =>
          fixture.identities
            .filter((i) => fixture.truth.get(i.id) === h)
            .map((i) => ids.get(`${i.connectionId}/${i.externalId}`) as string),
        );
      const community = new Set(humans.filter((_h, n) => n % 7 !== 0));
      const fixtureId = new Map(
        fixture.identities.map((i) => [`${i.connectionId}/${i.externalId}`, i.id]),
      );
      const roots = fixture.activity
        .filter((a) =>
          community.has(
            fixture.truth.get(fixtureId.get(`${a.connectionId}/${a.identityExternalId}`) ?? '') ??
              '',
          ),
        )
        .slice(0, 600);
      await tx.insert(schema.activityEvents).values(
        roots.map((a, n) => ({
          identityId: staffIds[n % staffIds.length] as string,
          connectionId: connections.get(a.connectionId) as string,
          externalId: `team-reply-${n}`,
          type: 'message',
          occurredAt: new Date(Date.parse(a.occurredAt) + (1 + (n % 72)) * 3_600_000),
          threadRef: String((a.payload as Record<string, unknown>).thread_ref),
        })),
      );
    });
    await t.system.execute('ANALYZE');
  }, 180000);
  afterAll(async () => t?.close());

  // Five defaults moved from analytics.activity to the rollups (P10). Each must
  // answer exactly as the SQL it replaced, whether the rows are rolled up, still
  // in the live tail, or both, and at every kind of bound.
  // Compare the archived query plans on today's conversation population.
  // Keep their shipped SQL unchanged for the upgrade and budget tests.
  const conversationSql = (text: string) =>
    text
      .replaceAll('first_at', 'first_post_at')
      .replace('thread_id is not null', 'thread_id is not null and is_thread_post')
      .replace('and a.is_team and', 'and a.is_team and a.is_thread_post and');
  const REWRITTEN = Object.entries(LIVE_ACTIVITY_HOME_REPORTS).map(([key, [old]]) => {
    const current = DEFAULT_REPORTS.find((r) => r.key === key);
    if (!old || !current) throw new Error(`missing ${key}`);
    return {
      key,
      old: key === 'responsiveness' ? conversationSql(old.sql) : old.sql,
      sql: current.sql,
    };
  });
  // And the rollup responsiveness it replaced, which kept the window only after
  // aggregating every thread's start.
  for (const [key, [old]] of [
    ...Object.entries(UNBOUNDED_START_HOME_REPORTS),
    ...Object.entries(LATERAL_START_HOME_REPORTS),
  ]) {
    const current = DEFAULT_REPORTS.find((r) => r.key === key);
    if (!old || !current) throw new Error(`missing ${key}`);
    REWRITTEN.push({ key, old: conversationSql(old.sql), sql: current.sql });
  }
  const BOUNDS = [
    { 1: null, 2: null },
    { 1: '2026-04-15', 2: '2026-09-27' },
    { 1: '2026-06-03T13:30:00Z', 2: '2026-08-20T08:15:00Z' },
    { 1: '2026-07-01T03:00:00Z', 2: '2026-07-01T20:00:00Z' },
    { 1: '2026-07-01T20:00:00Z', 2: '2026-07-02T03:00:00Z' },
    { 1: '2026-07-01', 2: '2026-08-01' },
  ];
  async function expectSameAsLive(phase: string) {
    for (const report of REWRITTEN)
      for (const params of BOUNDS) {
        // Superseded responsiveness SQL (LATERAL and unbounded-start) reads the
        // fenced thread view and deliberately loses the shipped cost budget.
        // Compare its result under the analyst role directly; budget policy is
        // asserted separately and must not prevent the equivalence oracle. Nor
        // may the 5 s analyst timeout: it reads every thread's history, which a
        // loaded machine can take longer than that over (the shipped query
        // below keeps the timeout).
        const lateral = report.key === 'responsiveness';
        const live = lateral
          ? await t.db.analyst(ws, async (tx) => {
              await tx.execute(
                sql`select set_config('app.analytics_include_non_persons', 'false', true)`,
              );
              await tx.execute(sql`set local statement_timeout = '60s'`);
              const result = await tx.execute(boundQuery(report.old, params));
              return { rows: result.rows, columns: result.fields.map((f) => ({ name: f.name })) };
            })
          : await runQuery(t.db, ws, { sql: report.old, params });
        const rolled = await runQuery(
          t.db,
          ws,
          { sql: report.sql, params },
          { defaultReport: report.key },
        );
        expect(rolled.rows, `${phase}: ${report.key} ${JSON.stringify(params)}`).toEqual(live.rows);
        if (lateral)
          expect(rolled.columns.map((c) => c.name)).toEqual(live.columns.map((c) => c.name));
        else expect(rolled.columns).toEqual(live.columns);
      }
  }
  const dirtyKeys = async () =>
    (
      await t.superuser.query(
        `select (select count(*) from analytics_private.contribution_days_dirty
                  where workspace_id = $1)::int as days,
                (select count(*) from analytics_private.thread_firsts_dirty
                  where workspace_id = $1)::int as threads`,
        [ws],
      )
    ).rows[0] as { days: number; threads: number };
  it('answers as the live definitions did: in the tail, rolled up, and both', async () => {
    const answered = await runQuery(
      t.db,
      ws,
      {
        sql: DEFAULT_REPORTS.find((r) => r.key === 'responsiveness')?.sql ?? '',
        params: { 1: '2026-04-15', 2: '2026-09-27' },
      },
      { defaultReport: 'responsiveness' },
    );
    expect(answered.rows.some((r) => Number(r.answered_threads) > 0)).toBe(true);
    // Before any refresh, every key the fixture wrote is dirty and read live.
    expect((await dirtyKeys()).days).toBeGreaterThan(0);
    await expectSameAsLive('tail');
    await t.db.tenant(ws, refreshAnalytics);
    const rolled = await t.superuser.query(
      'select count(*)::int as n from analytics_private.contribution_days where workspace_id = $1',
      [ws],
    );
    expect(rolled.rows[0].n).toBeGreaterThan(0);
    expect(await dirtyKeys()).toEqual({ days: 0, threads: 0 });
    // The refresh just emptied both dirty tables without shrinking them. Pin
    // the statistics a routine (auto)ANALYZE records at that moment: pages,
    // but no rows. Later dirty keys then look like none to the planner until
    // the next ANALYZE, and no live view may scan them once per rolled row.
    for (const table of ['contribution_days_dirty', 'thread_firsts_dirty'])
      await t.superuser.query(
        `alter table analytics_private.${table} set (autovacuum_enabled = false);
         analyze analytics_private.${table}`,
      );
    await expectSameAsLive('rolled up');
    // Later ingest on days, accounts and threads the rollups already hold.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type,
          occurred_at, thread_ref)
        select connection_id, 'late-' || id, identity_id, type,
          occurred_at - interval '1 hour', thread_ref
        from activity_events where external_id not like 'team-reply-%' order by id limit 3000`),
    );
    expect((await dirtyKeys()).days).toBeGreaterThan(0);
    await expectSameAsLive('rolled up and tail');
    for (const table of ['contribution_days_dirty', 'thread_firsts_dirty'])
      await t.superuser.query(`alter table analytics_private.${table} reset (autovacuum_enabled)`);
    await t.system.execute('ANALYZE');
  }, 300000);

  // After the test above: rolled up, plus dirty keys from later ingest.
  it.each([...new Set(REWRITTEN.map((r) => r.key))])(
    '%s reads its rollup (activity and email bounds under the benchmark)',
    async (key) => {
      const report = DEFAULT_REPORTS.find((r) => r.key === key);
      if (!report) throw new Error('missing default');
      const params = { 1: '2026-04-15', 2: '2026-09-27' };
      const explain = (analyze: boolean) =>
        t.db.analyst(ws, async (tx) => {
          await tx.execute(
            sql`select set_config('app.analytics_include_non_persons', 'false', true)`,
          );
          const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            analyze
              ? sql`explain (analyze, format json) ${boundQuery(report.sql, params, { allowArraySelect: true })}`
              : sql`explain (format json) ${boundQuery(report.sql, params, { allowArraySelect: true })}`,
          );
          const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw new Error('no plan');
          return root;
        });
      const rollup = key === 'responsiveness' ? 'thread_firsts' : 'contribution_days';
      // The plan shape, in every run: the report reads its rollup.
      const shape = await explain(false);
      expect(planNodes(shape).some((n) => n['Relation Name'] === rollup)).toBe(true);
      // Row and loop bounds depend on the machine and the planner's estimates;
      // AGENTS.md keeps them to DATABASE_PERFORMANCE_BENCHMARK=1.
      if (!benchmark) return;
      const plan = await explain(true);
      const read = (relation: string) =>
        planNodes(plan).filter((n) => n['Relation Name'] === relation);
      expect(read(rollup).some((n) => n['Actual Loops'] > 0)).toBe(true);
      // The fixture has no team domains, so no email observation is read.
      for (const n of read('observations')) expect(n['Actual Loops']).toBe(0);
      // Activity is read for dirty keys, or (responsiveness) the window's team
      // replies, never probed once per account.
      const { rows } = await t.superuser.query(
        key === 'responsiveness'
          ? `with d as (select distinct connection_id, thread_ref
               from analytics_private.thread_firsts_dirty where workspace_id = $1)
             select (select count(*) from d)::int as keys,
               (select count(*) from activity_events a join d using (connection_id, thread_ref)
                 where a.workspace_id = $1)::int as dirty,
               (select count(*) from activity_events where workspace_id = $1
                 and occurred_at >= $2 and occurred_at < $3)::int as window`
          : `with d as (select distinct identity_id, day
               from analytics_private.contribution_days_dirty where workspace_id = $1)
             select (select count(*) from d)::int as keys,
               (select count(*) from activity_events a join d on d.identity_id = a.identity_id
                 and d.day = (a.occurred_at at time zone 'UTC')::date
                 where a.workspace_id = $1)::int as dirty, 0 as window`,
        key === 'responsiveness' ? [ws, params[1], params[2]] : [ws],
      );
      const { keys, dirty, window } = rows[0] as { keys: number; dirty: number; window: number };
      // A scan runs once (or once per parallel worker); a probe at most once
      // per dirty key. Probes read only dirty keys' rows and the window's.
      const probes = read('activity_events').filter((n) => n['Actual Loops'] > 8);
      for (const n of probes) expect(n['Actual Loops']).toBeLessThanOrEqual(keys);
      const probedRows = probes.reduce(
        (sum, n) =>
          sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
        0,
      );
      expect(probedRows).toBeLessThanOrEqual(dirty + window);
      if (key !== 'responsiveness') return;
      // Count every stored row from lo onward, including those beyond hi,
      // plus all rows a per-thread probe might inspect (even filtered rows).
      const allowance = await threadFirstReadAllowance(t, ws, params[1], params[2]);
      expect(threadFirstRowsRead(plan)).toBeLessThanOrEqual(
        allowance.candidates + allowance.probes,
      );
    },
    60000,
  );
  it.skipIf(!benchmark)(
    'bounds a historical window with many later threads',
    async () => {
      // Database-wide ANALYZE must never change the shared 20k fixture's statistics.
      const h = await freshDatabase();
      try {
        const historicalWs = await seedWorkspace(h.system);
        const params = { 1: '2026-01-05', 2: '2026-01-12' };
        await h.db.tenant(historicalWs, async (tx) => {
          const connection = await seedConnection(tx);
          const author = await seedIdentity(tx, connection);
          // One account per thread: 100 in the window, 10,000 after it, and
          // 20,000 before it so a full-history scan still exceeds the allowance.
          await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id,
          type, occurred_at, thread_ref)
        select ${connection}::uuid, 'historical-' || n, ${author.id}::uuid, 'message',
          case when n <= 20000 then '2025-01-01'::timestamptz
               when n <= 20100 then '2026-01-06'::timestamptz
               else '2026-09-01'::timestamptz end,
          'historical-thread-' || n
        from generate_series(1, 30100) n`);
        });
        await h.db.tenant(historicalWs, refreshAnalytics);
        await h.system.execute('ANALYZE');
        const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
        if (!report) throw new Error('missing responsiveness');
        const result = await runQuery(
          h.db,
          historicalWs,
          { sql: report.sql, params },
          { defaultReport: report.key },
        );
        expect(result.rows).toEqual([
          { week: '2026-01-05', known_threads: 100, answered_threads: 0, median_hours: null },
        ]);
        const allowance = await threadFirstReadAllowance(h, historicalWs, params[1], params[2]);
        expect(allowance).toEqual({ candidates: 10100, probes: 100 });
        const plan = await h.db.analyst(historicalWs, async (tx) => {
          await tx.execute(
            sql`select set_config('app.analytics_include_non_persons', 'false', true)`,
          );
          const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            sql`explain (analyze, format json) ${boundQuery(report.sql, params, { allowArraySelect: true })}`,
          );
          const root = rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!root) throw new Error('no plan');
          return root;
        });
        expect(threadFirstRowsRead(plan)).toBeGreaterThanOrEqual(allowance.candidates);
        expect(threadFirstRowsRead(plan)).toBeLessThanOrEqual(
          allowance.candidates + allowance.probes,
        );
      } finally {
        await h.close();
      }
    },
    60000,
  );

  it('gives get_metric the shipped budget only for the compiler text of its own input', async () => {
    const input = {
      name: 'responsiveness',
      grain: 'week',
      period: { start: '2026-04-15', end: '2026-09-27' },
    } as const;
    const { query } = metricQuery(input);
    // Unverified array syntax is refused before EXPLAIN, at any estimated cost.
    // The same text pasted into run_query cannot claim compiler provenance.
    await expect(runQuery(t.db, ws, query)).rejects.toThrow(/ARRAY subqueries are reserved/);
    // A different metric input cannot vouch for this text either.
    await expect(
      runQuery(t.db, ws, query, { metric: { ...input, grain: 'month' } }),
    ).rejects.toThrow(/ARRAY subqueries are reserved/);
    const metric = await getMetric(t.db, ws, input);
    expect(metric.rows.length).toBeGreaterThan(0);
  });

  it.each([
    ['active-weekly', 'active_members', 'week'],
    ['new-vs-returning', 'new_members', 'month'],
    ['source-mix', 'source_mix', undefined],
    ['responsiveness', 'responsiveness', 'week'],
    ['retention-cohorts', 'retention', 'month'],
  ] as const)('%s agrees with get_metric on the synthetic fixture', async (key, name, grain) => {
    const report = DEFAULT_REPORTS.find((r) => r.key === key);
    if (!report) throw new Error('missing default');
    const period = { start: '2026-04-15', end: '2026-09-27' };
    const metric = await getMetric(t.db, ws, { name, grain, period });
    const home = await runQuery(
      t.db,
      ws,
      { sql: report.sql, params: { 1: period.start, 2: period.end } },
      { defaultReport: key },
    );
    expect(home.rows.length).toBeGreaterThan(0);
    if (name === 'source_mix') {
      // Home orders sources by size; the metric by name.
      const bySource = (a: { source?: unknown }, b: { source?: unknown }) =>
        String(a.source).localeCompare(String(b.source));
      expect([...home.rows].sort(bySource)).toEqual([...metric.rows].sort(bySource));
      return;
    }
    const expected = metric.rows.map((row) => {
      if (name === 'active_members') return { week: row.period, members: row.members };
      if (name === 'new_members')
        return { month: row.period, kind: row.kind, members: row.members };
      if (name === 'responsiveness')
        return {
          week: row.period,
          known_threads: row.known_threads,
          answered_threads: row.answered_threads,
          median_hours: row.median_seconds === null ? null : Number(row.median_seconds) / 3600,
        };
      const { month, ...rest } = row;
      const m = new Date(String(month));
      const c = new Date(String(row.cohort));
      return {
        ...rest,
        month_number:
          (m.getUTCFullYear() - c.getUTCFullYear()) * 12 + m.getUTCMonth() - c.getUTCMonth(),
      };
    });
    expect(home.rows).toEqual(expected);
  });
  it.each(DEFAULT_REPORTS)(
    '$key returns its declared columns, untruncated',
    async (report) => {
      const result = await runQuery(
        t.db,
        ws,
        { sql: report.sql, params: { '1': '2026-04-01', '2': '2026-09-27' } },
        { defaultReport: report.key },
      );
      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.columns.map((c) => c.name)).toEqual(report.columns);
      expect(result.truncated).toBe(false);
      if (benchmark) expect(result.duration_ms).toBeLessThan(5000);
      console.info(
        `${report.key}: ${result.rows.length} rows, ${Math.round(result.duration_ms)}ms, truncated=${result.truncated}`,
      );
    },
    15000,
  );
});

describe.skipIf(databaseUrl() === null)('responsiveness with uneven workspace statistics', () => {
  type State = 'clean' | 'dirty' | 'mixed';
  async function check(
    workspaces: number,
    state: State,
    measure: boolean,
    shape: 'current' | 'lateral' = 'current',
    larger = false,
  ) {
    // Every case owns its database: ANALYZE must not skew the shared 20k fixture.
    const h = await freshDatabase();
    try {
      if (shape === 'lateral') {
        // Measure main's old SQL AND its old view. Otherwise the new view
        // would repair the baseline too and hide failures main already had.
        // CREATE OR REPLACE keeps the existing owner and grants. This only
        // changes this benchmark's disposable database, never the shared one.
        const migration = readFileSync(
          new URL('../../db/migrations/0321_analytics_contribution_rollups.sql', import.meta.url),
          'utf8',
        );
        const view = migration.match(
          /CREATE VIEW analytics\.thread_firsts[\s\S]*?;(?=--> statement-breakpoint)/,
        )?.[0];
        if (!view) throw new Error('missing archived thread_firsts view');
        // PostgreSQL requires the appended column even though the archived SQL never reads it.
        await h.superuser.query(
          view
            .replace('CREATE VIEW', 'CREATE OR REPLACE VIEW')
            .replace(
              'r.first_at, m.is_team',
              'r.first_at, m.is_team, null::timestamptz as first_post_at',
            ),
        );
      }
      const sizes = measure
        ? larger
          ? [1200, 12000, 36000]
          : [600, 6000, 18000]
        : [200, 1000, 4000];
      const fixtures: { ws: string; connection: string; visitor: string; count: number }[] = [];
      for (const count of sizes.slice(0, workspaces)) {
        const ws = await seedWorkspace(h.system);
        const fixture = await h.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          const visitor = await seedIdentity(tx, connection, { externalId: 'visitor' });
          const staff = await seedIdentity(tx, connection, { externalId: 'staff' });
          const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
          if (!tag) throw new Error('missing team');
          await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: tag.id });
          for (let offset = 0; offset < count; offset += 500) {
            const authors = Array.from({ length: Math.min(500, count - offset) }, (_, n) => ({
              id: randomUUID(),
              memberId: randomUUID(),
              externalId: String(offset + n + 1),
            }));
            await tx.insert(schema.members).values(authors.map((a) => ({ id: a.memberId })));
            await tx.insert(schema.identities).values(
              authors.map((a) => ({
                ...a,
                connectionId: connection,
                sourceKind: 'github' as const,
              })),
            );
          }
          await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id,
              type, occurred_at, thread_ref)
            select ${connection}::uuid, 'root-' || external_id, id, 'message',
              case when external_id::int <= ${count * 0.8} then '2025-01-01'::timestamptz
                   when external_id::int <= ${count * 0.9} then '2026-01-06'::timestamptz
                   else '2026-09-01'::timestamptz end, 'thread-' || external_id
            from identities where connection_id = ${connection}::uuid and external_id ~ '^[0-9]+$'`);
          // A later author makes old threads candidates, so the earlier set
          // must actually remove them. Some new threads remain unanswered.
          await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id,
              type, occurred_at, thread_ref)
            select ${connection}::uuid, 'visitor-' || n, ${visitor.id}::uuid, 'message',
              '2026-01-07'::timestamptz, 'thread-' || n
            from generate_series(1, ${count * 0.8}::int) n`);
          await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id,
              type, occurred_at, thread_ref)
            select connection_id, 'reply-' || external_id, ${staff.id}::uuid, 'message',
              occurred_at + interval '1 hour', thread_ref
            from activity_events where external_id like 'root-%'
              and substring(external_id from '^root-([0-9]+)$')::int % 3 <> 0`);
          return { ws, connection, visitor: visitor.id, count };
        });
        fixtures.push(fixture);
        await h.db.tenant(ws, refreshAnalytics);
      }
      // Real multi-tenant statistics, followed by dirty-key changes without
      // re-ANALYZE: exercise both uneven populations and stale dirty estimates.
      await h.system.execute('ANALYZE');
      const target = fixtures[0];
      if (!target) throw new Error('missing target');
      if (state !== 'clean')
        await h.db.tenant(target.ws, (tx) =>
          tx.execute(sql`
          insert into activity_events(connection_id, external_id, identity_id, type, occurred_at, thread_ref)
          select ${target.connection}::uuid, 'late-' || n, ${target.visitor}::uuid, 'message',
            (case when n <= ${target.count * 0.8} then '2025-01-01'::timestamptz
                  when n <= ${target.count * 0.9} then '2026-01-06'::timestamptz
                  else '2026-09-01'::timestamptz end) + interval '2 hours', 'thread-' || n
          from generate_series(1, ${state === 'dirty' ? target.count : target.count / 2}::int) n`),
        );
      const dirty = await h.superuser.query<{ n: number }>(
        'select count(*)::int as n from analytics_private.thread_firsts_dirty where workspace_id = $1',
        [target.ws],
      );
      expect(dirty.rows[0]?.n).toBe(
        state === 'clean' ? 0 : state === 'dirty' ? target.count : target.count / 2,
      );
      const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
      if (!report) throw new Error('missing responsiveness');
      const text =
        shape === 'current' ? report.sql : LATERAL_START_HOME_REPORTS.responsiveness[0]?.sql;
      if (!text) throw new Error('missing archived LATERAL responsiveness');
      // Only the archived diagnostic gets longer to finish, so a >5s plan can
      // still report its reads/loops. Production and current-text checks keep
      // the analyst's ordinary five-second timeout and admission budget.
      const prepare = async (tx: TenantTx) => {
        await tx.execute(
          sql`select set_config('app.analytics_include_non_persons', 'false', true)`,
        );
        if (shape === 'lateral') await tx.execute(sql`set local statement_timeout = '60s'`);
      };
      for (const params of [
        { 1: '2026-01-05', 2: '2026-01-12' },
        { 1: '2026-01-01', 2: '2026-10-01' },
      ]) {
        const started = performance.now();
        const result =
          shape === 'current'
            ? await runQuery(h.db, target.ws, { sql: text, params }, { defaultReport: report.key })
            : await h.db.analyst(target.ws, async (tx) => {
                await prepare(tx);
                return tx.execute(boundQuery(text, params));
              });
        const elapsedMs = performance.now() - started;
        expect(result.rows.reduce((n, r) => n + Number(r.known_threads), 0)).toBe(
          target.count * (params[2] === '2026-01-12' ? 0.1 : 0.2),
        );
        for (const old of [LIVE_ACTIVITY_HOME_REPORTS.responsiveness[0]]) {
          if (!old) throw new Error('missing oracle');
          // Compare definitions under the same analyst role; the superseded
          // text's deliberately lower EXPLAIN ceiling is tested separately.
          const oracle = await h.db.analyst(target.ws, async (tx) => {
            await tx.execute(
              sql`select set_config('app.analytics_include_non_persons', 'false', true)`,
            );
            return tx.execute(boundQuery(old.sql, params));
          });
          expect(result.rows).toEqual(oracle.rows);
        }
        if (!measure) continue;
        const plan = await h.db.analyst(target.ws, async (tx) => {
          await prepare(tx);
          const { rows } = await tx.execute<{
            'QUERY PLAN': { Plan: PlanNode; 'Execution Time': number }[];
          }>(
            sql`explain (analyze, buffers, format json) ${boundQuery(text, params, { allowArraySelect: shape === 'current' })}`,
          );
          const plan = rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw new Error('missing plan');
          return plan;
        });
        const allowance = await threadFirstReadAllowance(h, target.ws, params[1], params[2]);
        const read = (relation: string) =>
          planNodes(plan.Plan)
            .filter((n) => n['Relation Name'] === relation)
            .reduce(
              (sum, n) =>
                sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
              0,
            );
        // A constant number of whole-population passes is allowed; multiplying
        // the member view by hundreds of candidate threads is not. Include
        // other workspaces in case PostgreSQL chooses a sequential RLS scan.
        const population = fixtures.reduce((n, f) => n + f.count + 2, 0);
        // A member lookup per identity is legitimate. A scan of most of the
        // workspace repeated per candidate is the regression, even when the
        // other tenants make a database-wide row allowance generous.
        const memberScans = planNodes(plan.Plan).filter(
          (n) =>
            n['Relation Name'] === 'members' &&
            n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) >= target.count / 2,
        );
        console.info('uneven responsiveness benchmark', {
          shape,
          viewMigration: shape === 'lateral' ? '0321' : '0329',
          workspaces,
          state,
          sizes: sizes.slice(0, workspaces),
          params,
          elapsedMs,
          executionMs: plan['Execution Time'],
          executionLimitMs: 5000,
          threadFirstRows: threadFirstRowsRead(plan.Plan),
          threadFirstLimit: allowance.candidates + allowance.probes,
          memberRows: read('members'),
          memberRowLimit: population * 12,
          memberScanLoops: memberScans.map((n) => n['Actual Loops']),
          memberScanLoopLimit: 8,
          memberLookupMaxLoops: Math.max(
            0,
            ...planNodes(plan.Plan)
              .filter((n) => n['Relation Name'] === 'members')
              .map((n) => n['Actual Loops']),
          ),
          activityRows: read('activity_events'),
          activityRowLimit: population * 12,
        });
        // Old SQL is a diagnostic baseline, not a performance gate. It still
        // has to return exactly the live oracle's rows in both windows.
        if (shape === 'lateral') continue;
        expect(threadFirstRowsRead(plan.Plan)).toBeLessThanOrEqual(
          allowance.candidates + allowance.probes,
        );
        for (const node of memberScans) expect(node['Actual Loops']).toBeLessThanOrEqual(8);
        expect(read('members')).toBeGreaterThan(0);
        expect(read('members')).toBeLessThanOrEqual(population * 12);
        // Two dirty-key recounts and the window's team timeline, never one
        // complete activity scan per candidate. The fixture has < 3 rows/person.
        expect(read('activity_events')).toBeLessThanOrEqual(population * 12);
        expect(plan['Execution Time']).toBeLessThan(5000);
      }
    } finally {
      await h.close();
    }
  }
  it.each(
    [2, 3].flatMap((workspaces) =>
      (['clean', 'dirty', 'mixed'] as const).map((state) => ({ workspaces, state })),
    ),
  )(
    '$workspaces uneven workspaces, $state rollups, narrow and wide windows',
    async ({ workspaces, state }) => check(workspaces, state, benchmark),
    180000,
  );
  it.skipIf(!benchmark)(
    'bounds reads after multi-workspace ANALYZE on a larger mixed fixture',
    async () => check(3, 'mixed', true, 'current', true),
    180000,
  );
  it
    .skipIf(!benchmark)
    .each(
      [2, 3].flatMap((workspaces) =>
        (['clean', 'dirty', 'mixed'] as const).map((state) => ({ workspaces, state })),
      ),
    )(
    'archived LATERAL baseline: $workspaces uneven workspaces, $state rollups',
    async ({ workspaces, state }) => check(workspaces, state, true, 'lateral'),
    360000,
  );
  it.skipIf(!benchmark)(
    'archived LATERAL baseline: larger mixed fixture',
    async () => check(3, 'mixed', true, 'lateral', true),
    360000,
  );
});
