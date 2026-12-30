import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { runQuery } from '../src/analytics.js';
import { boundQuery } from '../src/analytics-guard.js';
import {
  getMetric,
  getMetricWithQuery,
  METRIC_OPTIONS,
  MetricInput,
  MetricName,
  metricQuery,
} from '../src/metrics/index.js';

const period = { start: '2026-08-01', end: '2026-09-01' };

// Exercise the real guard and executor with a controlled EXPLAIN cost, so budget
// policy tests do not depend on Postgres statistics or a particular query plan.
function analystWithCost(cost: number): TenantDb {
  const dialect = new PgDialect();
  const tx = {
    execute: async (statement: SQL) => {
      const text = dialect.sqlToQuery(statement).sql;
      if (text.startsWith('explain'))
        return { rows: [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': cost } }] }] };
      return {
        rows: [],
        fields: text.includes('with bounded_rows as materialized')
          ? [{ name: '__ocmgr_result_bytes_truncated', dataTypeID: 16 }]
          : [],
      };
    },
  } as unknown as TenantTx;
  return { analyst: async (_workspace, fn) => fn(tx) } as TenantDb;
}

describe('metric query cost budgets', () => {
  const input = { name: 'active_members', grain: 'week', period } as const;
  const { query } = metricQuery(input);

  it('gives get_metric exactly the 10M ceiling', async () => {
    await expect(getMetric(analystWithCost(10_000_000), 'workspace', input)).resolves.toMatchObject(
      {
        rows: [],
        sql: query.sql,
      },
    );
    await expect(getMetric(analystWithCost(10_000_001), 'workspace', input)).rejects.toThrow(
      'Estimated query cost exceeds 10,000,000',
    );
  });

  it.each([
    { name: 'compiled SQL without metadata', query, options: {} },
    {
      name: 'a different grain',
      query,
      options: { metric: { ...input, grain: 'month' as const } },
    },
    {
      name: 'altered period bindings',
      query: { ...query, params: { ...query.params, 1: '2000-01-01' } },
      options: { metric: input },
    },
    {
      name: 'altered bot visibility',
      query: { ...query, include_non_persons: true },
      options: { metric: input },
    },
    { name: 'altered row limit', query: { ...query, limit: 5 }, options: { metric: input } },
    { name: 'altered SQL', query: { ...query, sql: `${query.sql} ` }, options: { metric: input } },
    {
      name: 'arbitrary SQL',
      query: { sql: 'select count(*) from analytics.members' },
      options: { metric: input },
    },
  ])('keeps exactly the 100k ceiling for $name', async ({ query, options }) => {
    await expect(
      runQuery(analystWithCost(100_000), 'workspace', query, options),
    ).resolves.toMatchObject({ rows: [], sql: query.sql });
    await expect(runQuery(analystWithCost(100_001), 'workspace', query, options)).rejects.toThrow(
      'Estimated query cost exceeds 100,000',
    );
  });
});

describe('metric inputs and guarded SQL selection', () => {
  it('rejects unknown names, invalid dates/ranges and unsupported options', () => {
    for (const input of [
      { name: 'invented', period },
      { name: 'active_members', period: { start: '2026-02-30', end: period.end } },
      { name: 'active_members', period: { start: '0000-01-01', end: '0001-01-01' } },
      { name: 'active_members', period: { start: period.end, end: period.start } },
      { name: 'active_members', period: { start: '2000-01-01', end: period.end } },
    ])
      expect(MetricInput.safeParse(input).success).toBe(false);
    expect(() => MetricInput.parse({ name: 'reactivation', period, grain: 'day' })).toThrow(
      'supports grain: none',
    );
    expect(() => MetricInput.parse({ name: 'source_mix', period, group_by: 'segment' })).toThrow(
      'supports group_by: source',
    );
  });
  it.each([
    ['2020-01-01', '2030-01-01', true],
    ['2020-01-01', '2030-01-02', false],
    ['2020-02-29', '2030-02-28', true],
    ['2020-02-29', '2030-03-01', false],
    ['2014-02-28', '2024-02-29', false],
  ])('bounds ten calendar years from %s through %s', (start, end, allowed) => {
    expect(MetricInput.safeParse({ name: 'active_members', period: { start, end } }).success).toBe(
      allowed,
    );
  });
  it.each(MetricName.options)('%s uses only supported guarded queries with bound dates', (name) => {
    const options = METRIC_OPTIONS[name];
    for (const grain of [undefined, ...options.grains])
      for (const team of [false, true]) {
        const { query } = metricQuery(MetricInput.parse({ name, period, grain, team }));
        expect(() => boundQuery(query.sql, query.params, { allowArraySelect: true })).not.toThrow();
        expect(query.sql).not.toContain(period.start);
        expect(query.include_non_persons).toBe(team);
        expect(/not (?:[a-z]+\.)?is_team\b/.test(query.sql)).toBe(!team);
      }
  });
  it('preserves contribution predicates and staff-only replies', () => {
    const active = metricQuery({ name: 'active_members', period, grain: 'week' }).query;
    expect(active.sql).toContain('is_contribution');
    expect(active.sql).toContain("date_trunc('week'");
    const reply = metricQuery({ name: 'responsiveness', period, team: true }).query;
    expect(reply.sql).toContain('where is_team and thread_id is not null');
    expect(reply.sql).not.toContain('not is_team');
    expect(metricQuery({ name: 'reactivation', period }).query.params).toEqual({
      1: '2026-07-01',
      2: period.start,
      3: period.end,
    });
  });
  it('adds units and coverage to the actual query result, including truncation', async () => {
    const result = await getMetricWithQuery(
      async (query) => ({
        rows: [{ source: 'slack', members: 3 }],
        columns: [
          { name: 'source', type: 'text' },
          { name: 'members', type: 'integer' },
        ],
        truncated: true,
        duration_ms: 1,
        sql: query.sql,
      }),
      { name: 'source_mix', period },
    );
    expect(result.columns[1]).toMatchObject({ unit: 'people', label: 'members' });
    expect(result.notes.join(' ')).toContain('not additive');
    expect(result.notes.join(' ')).toContain('truncated');
  });
});

it('defaults retention to recent whole-month cohorts and permits an explicit wider range', () => {
  const window = metricQuery({ name: 'retention', period }).query;
  const all = metricQuery({ name: 'retention', period, cohort_range: 'all' }).query;
  expect(window.sql).toContain("first_seen >= date_trunc('month', $1::timestamptz)");
  expect(all.sql).not.toContain('first_seen >=');
  expect(() => boundQuery(all.sql, all.params)).not.toThrow();
  expect(() => MetricInput.parse({ name: 'active_members', period, cohort_range: 'all' })).toThrow(
    'retention only',
  );
  expect(() => MetricInput.parse({ name: 'retention', period, cohort_range: 'last_6' })).toThrow();
});

it.each([
  'active_members',
  'new_members',
  'activity_by_source',
  'source_mix',
  'segment_movement',
  'responsiveness',
] as const)('%s fills every supported grain without zeroing medians', (name) => {
  for (const grain of ['day', 'week', 'month'] as const) {
    const { query } = metricQuery({ name, grain, period });
    expect(query.sql).toContain(`generate_series(date_trunc('${grain}', $1::timestamptz)`);
    expect(query.sql).toContain('period < $2::timestamptz');
    expect(query.sql).toContain('coalesce(m.');
    expect(() => boundQuery(query.sql, query.params, { allowArraySelect: true })).not.toThrow();
    if (name === 'responsiveness') expect(query.sql).not.toContain('coalesce(m.median_seconds');
  }
});

// Saved-report bounds can be timestamps even though get_metric accepts dates only.
it('keeps complementary rollup/live window branches at every existence grain', () => {
  for (const name of ['active_members', 'new_members', 'source_mix', 'retention'] as const)
    for (const grain of name === 'retention'
      ? ([undefined, 'month'] as const)
      : ([undefined, 'day', 'week', 'month'] as const)) {
      const { query } = metricQuery({ name, period, ...(grain ? { grain } : {}) });
      expect(query.sql).toContain('from analytics.contribution_days');
      expect(query.sql).toContain('$1::timestamptz::date < $2::timestamptz::date');
      expect(query.sql).toContain('$1::timestamptz::date >= $2::timestamptz::date');
      expect(query.sql).toContain('last_at >= $1::timestamptz and first_at < $2::timestamptz');
      expect(query.sql).toMatch(
        /occurred_at >= \$1::timestamptz and (?:a\.)?occurred_at < \$2::timestamptz/,
      );
    }
});
it('keeps event counts live because partial-day rollups cannot count them exactly', () => {
  for (const name of ['contributor_funnel', 'activity_by_source'] as const) {
    const { query } = metricQuery({ name, period });
    expect(query.sql).toContain('from analytics.activity');
    expect(query.sql).not.toContain('analytics.contribution_days');
  }
});
it('uses window candidates and the earlier-start probe for every responsiveness grain', () => {
  for (const grain of [undefined, 'day', 'week', 'month'] as const) {
    const { query } = metricQuery({ name: 'responsiveness', period, ...(grain ? { grain } : {}) });
    expect(query.sql).toContain('from analytics.thread_firsts');
    expect(query.sql).toContain(
      'first_post_at >= $1::timestamptz group by thread_id having min(first_post_at) < $2::timestamptz',
    );
    expect(query.sql).toContain('left join earlier e on e.thread_id = c.thread_id');
    expect(query.sql).toContain('p.thread_id = any(array(select c.thread_id from candidates c))');
  }
});

describe('responsiveness syntax provenance', () => {
  const metric = { name: 'responsiveness', grain: 'week', period } as const;
  const { query } = metricQuery(metric);
  it('allows verified compiler output with its budget', async () => {
    await expect(
      runQuery(analystWithCost(10_000_000), 'workspace', query, { metric }),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      runQuery(analystWithCost(10_000_001), 'workspace', query, { metric }),
    ).rejects.toThrow('Estimated query cost exceeds 10,000,000');
  });
  it.each([
    { query, options: {} },
    { query, options: { metric: { ...metric, grain: 'month' as const } } },
    { query: { ...query, params: { ...query.params, 1: '2000-01-01' } }, options: { metric } },
    { query: { ...query, include_non_persons: true }, options: { metric } },
    { query: { ...query, limit: 5 }, options: { metric } },
    { query: { ...query, sql: `${query.sql} ` }, options: { metric } },
  ])(
    'refuses unverified syntax even below the ordinary cost ceiling: %j',
    async ({ query, options }) => {
      await expect(runQuery(analystWithCost(1), 'workspace', query, options)).rejects.toMatchObject(
        { code: 'USAGE', message: expect.stringContaining('ARRAY subqueries are reserved') },
      );
    },
  );
  it('accepts only an exact server-seeded current default and refuses caller flags and saved copies', async () => {
    const { DEFAULT_REPORT_SQL } = await import('../src/default-report-sql.js');
    const { createReport, createSeededReport } = await import('../src/analytics-reports.js');
    const { DEFAULT_REPORTS } = await import('../src/default-reports.js');
    const sql = DEFAULT_REPORT_SQL.responsiveness;
    const query = { sql, params: { 1: null, 2: null } };
    await expect(
      runQuery(analystWithCost(10_000_000), 'workspace', query, {
        defaultReport: 'responsiveness',
      }),
    ).resolves.toMatchObject({ rows: [] });
    for (const [text, key] of [
      [sql, undefined],
      [sql, 'active-weekly'],
      [`${sql} `, 'responsiveness'],
    ] as const)
      await expect(
        runQuery(
          analystWithCost(1),
          'workspace',
          { ...query, sql: text },
          { defaultReport: key ?? null },
        ),
      ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      runQuery(analystWithCost(1), 'workspace', {
        ...query,
        allowArraySelect: true,
      } as typeof query),
    ).rejects.toThrow(/Unrecognized key/);
    const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
    if (!report) throw new Error('missing responsiveness');
    const { key: _key, columns: _columns, ...input } = report;
    await expect(
      createSeededReport(
        {} as TenantTx,
        'responsiveness',
        { ...input, sql: `${input.sql} ` },
        { type: 'system' },
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(createReport({} as TenantTx, input, { type: 'user' })).rejects.toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('ARRAY subqueries are reserved'),
    });
  });
});
