import { describe, expect, it } from 'vitest';
import { ANALYTICS_COST_CEILING, savedReportCostCeiling } from '../src/analytics.js';
import { boundQuery, validateQuery } from '../src/analytics-guard.js';
import { wrapDescription } from '../src/charts.js';
import { runDescription } from '../src/default-report-descriptions.js';
import { DEFAULT_REPORT_SQL } from '../src/default-report-sql.js';
import {
  ALL_ACTIVITY_HOME_REPORTS,
  LATERAL_START_HOME_REPORTS,
  LIVE_ACTIVITY_HOME_REPORTS,
  MONTH_START_HOME_REPORTS,
  UNBOUNDED_START_HOME_REPORTS,
} from '../src/default-report-versions.js';
import { DEFAULT_REPORTS } from '../src/default-reports.js';
import { HOME_METRICS, metricReportSql } from '../src/metrics/reports.js';

/*
 * On the 20k fixture, six bars on a temporal axis are hairlines, a nominal
 * axis ignores the SQL's order, a lone answered week on a line is invisible,
 * and the theme truncates long ordinal labels. The specs are data, so the
 * shapes are asserted here.
 */
it('draws the defaults so the fixture reads: banded months, sorted sources, visible points', () => {
  const spec = (key: string) =>
    DEFAULT_REPORTS.find((r) => r.key === key)?.chart as {
      mark: unknown;
      encoding: Record<string, Record<string, unknown>>;
    };
  expect(spec('new-vs-returning').encoding.x).toMatchObject({
    type: 'ordinal',
    timeUnit: 'utcyearmonth',
  });
  expect(spec('source-mix').encoding.y).toMatchObject({ sort: '-x' });
  expect(spec('responsiveness').mark).toMatchObject({ type: 'line', point: true });
  const stages = [
    ...(DEFAULT_REPORTS.find((r) => r.key === 'contributor-funnel')?.sql ?? '').matchAll(
      /select '([^']+)'(?: as stage)?,/g,
    ),
  ].map((m) => m[1] ?? '');
  expect(stages).toEqual(['≥1 event', '≥2 events', '≥3 weeks']);
  for (const stage of stages) expect(stage.length).toBeLessThanOrEqual(10);
});

it.each(DEFAULT_REPORTS)('$key retains its chart fields and passes the analyst guard', (report) => {
  for (const params of [
    { 1: null, 2: null },
    { 1: '2026-08-15', 2: '2026-10-01' },
  ])
    expect(() => boundQuery(report.sql, params, { allowArraySelect: true })).not.toThrow();
  expect(validateQuery(report.sql, { allowArraySelect: true }).columns).toEqual(report.columns);
  const fields = [...JSON.stringify(report.chart).matchAll(/"field":"([^"]+)"/g)].map((m) => m[1]);
  expect(fields.length).toBeGreaterThan(0);
  for (const field of fields) expect(report.columns).toContain(field);
});

it.each(DEFAULT_REPORTS)('labels the selected range only for the shipped $key definition', (r) => {
  const report = { ...r, default_key: r.key };
  const params = { 1: '2026-09-21', 2: '2026-12-14' };
  const caption = runDescription(report, params);
  expect(caption).toContain('2026-09-21 to 2026-12-14 (exclusive), UTC');
  expect(caption).not.toMatch(/90 days|12 weeks|six calendar months|in progress/i);
  expect(wrapDescription(caption ?? '').join(' ')).toBe(caption);
  expect(runDescription(report, r.params)).toBe(r.description);
  expect(runDescription({ ...report, sql: `${r.sql} ` }, params)).toBe(r.description);
  expect(runDescription({ ...report, default_key: null }, params)).toBe(r.description);
  expect(runDescription({ ...report, description: null }, params)).toBeNull();
});

it('handles partial, offset and relative date bounds without guessing a calendar date', () => {
  const report = DEFAULT_REPORTS.find((r) => r.key === 'active-weekly');
  if (!report) throw new Error('Missing default');
  const caption = (params: Record<string, unknown>) =>
    runDescription({ ...report, default_key: report.key }, params);
  expect(caption({ 1: '', 2: '' })).toBe(report.description);
  expect(caption({ 1: '2026-09-21', 2: '' })).toContain('2026-09-21 to now');
  expect(caption({ 1: '2026-09-21', 2: null })).toContain('2026-09-21 to now');
  expect(caption({ 1: null, 2: '2026-12-14T01:00:00+01:00' })).toContain(
    'rolling start to 2026-12-14T00:00:00.000Z',
  );
  expect(caption({ 1: '2026-11-14T23:59:59.999999Z' })).toMatch(/^Selected period\./);
  expect(caption({ 1: 'yesterday', 2: 'today' })).toMatch(/^Selected period\./);
});

it('does not describe an older monthly split as if already upgraded', () => {
  const [legacy] = MONTH_START_HOME_REPORTS['new-vs-returning'];
  if (!legacy) throw new Error('Missing historical default');
  const caption = runDescription(
    { ...legacy, default_key: 'new-vs-returning' },
    { 1: '2026-11-15', 2: '2026-12-01' },
  );
  expect(caption).toContain('2026-11-15');
  expect(caption).toContain('Earlier report definition');
  expect(caption).not.toContain('first seen in the selected part');
});

it('keeps Home windows and presentation as parameters of the shared metrics', () => {
  const weekly = metricReportSql(HOME_METRICS['active-weekly']);
  expect(weekly).toContain("date_trunc('week', day)::date as week");
  expect(weekly).toContain("now() - interval '12 weeks'");
  expect(weekly).toContain('generate_series');
  expect(weekly).toContain('coalesce(m.members, 0)');
  const reply = metricReportSql(HOME_METRICS.responsiveness);
  expect(reply).toContain('/ 3600 as median_hours');
  expect(reply).toContain('count(replied_at)::int as answered_threads');
  expect(reply).toContain('where is_team and thread_id is not null');
  const retention = metricReportSql(HOME_METRICS['retention-cohorts']);
  expect(retention).toContain("date_trunc('month', now()) - interval '5 months'");
  expect(retention).toContain('as month_number');
  expect(retention).toContain("first_seen >= date_trunc('month',");
  expect(retention).toContain('<= now()');
});

function expectCompiledDefault(key: keyof typeof HOME_METRICS, sql: string) {
  expect(sql).toBe(metricReportSql(HOME_METRICS[key]));
}
function expectBoundedThreadStarts(sql: string) {
  expect(sql).toContain('where not is_team and first_post_at >= ');
  expect(sql).toContain('group by thread_id having min(first_post_at) < ');
  expect(sql).toContain('select distinct p.thread_id from analytics.thread_firsts p');
  expect(sql).toContain('p.thread_id = any(array(select c.thread_id from candidates c))');
  expect(sql).toContain('where e.thread_id is null');
}
it.each(DEFAULT_REPORTS)('$key is exactly the shared compiled metric', ({ key, sql }) => {
  expectCompiledDefault(key as keyof typeof HOME_METRICS, sql);
  expect(sql).toBe(DEFAULT_REPORT_SQL[key as keyof typeof HOME_METRICS]);
});
it('rejects executable predicate and probe mutations without a database', () => {
  const sql = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness')?.sql ?? '';
  expectCompiledDefault('responsiveness', sql);
  expectBoundedThreadStarts(sql);
  for (const mutated of [
    sql.replace('first_post_at >= ', 'first_at > '),
    sql.replace(/ left join earlier[\s\S]*?where e.thread_id is null/, ''),
  ]) {
    expect(mutated).not.toBe(sql);
    expect(() => expectCompiledDefault('responsiveness', mutated)).toThrow();
    expect(() => expectBoundedThreadStarts(mutated)).toThrow();
  }
});

it('reads the contribution rollups, with activity only for a window inside one UTC day', () => {
  for (const key of [
    'active-weekly',
    'new-vs-returning',
    'source-mix',
    'retention-cohorts',
  ] as const) {
    const text = DEFAULT_REPORT_SQL[key];
    expect(text, key).toContain('from analytics.contribution_days');
    // Both branches carry complementary day tests, so exactly one runs.
    expect(text, key).toMatch(/::date < \(case when \$2::timestamptz/);
    expect(text, key).toMatch(/::date >= \(case when \$2::timestamptz/);
  }
  expect(DEFAULT_REPORT_SQL.responsiveness).toContain('from analytics.thread_firsts');
});

describe('the saved-report cost budget', () => {
  it.each(DEFAULT_REPORTS)(
    'applies to the seeded $key report holding its exact shipped text',
    (r) => {
      expect(savedReportCostCeiling(r.sql, r.key)).toBeGreaterThan(ANALYTICS_COST_CEILING);
    },
  );
  it.each(DEFAULT_REPORTS)('does not apply to a copy of $key, an edit or another key', (r) => {
    // A user's copy has no default key, whatever its SQL says.
    expect(savedReportCostCeiling(r.sql, null)).toBe(ANALYTICS_COST_CEILING);
    expect(savedReportCostCeiling(r.sql)).toBe(ANALYTICS_COST_CEILING);
    expect(savedReportCostCeiling(`${r.sql} `, r.key)).toBe(ANALYTICS_COST_CEILING);
    expect(savedReportCostCeiling(r.sql.replace('select', 'SELECT'), r.key)).toBe(
      ANALYTICS_COST_CEILING,
    );
    const other = DEFAULT_REPORTS.find((o) => o.key !== r.key);
    expect(savedReportCostCeiling(r.sql, other?.key)).toBe(ANALYTICS_COST_CEILING);
    expect(savedReportCostCeiling(r.sql, 'toString')).toBe(ANALYTICS_COST_CEILING);
  });
  it('does not apply to superseded shipped SQL or to user SQL', () => {
    for (const [key, versions] of [
      ...Object.entries(LIVE_ACTIVITY_HOME_REPORTS),
      ...Object.entries(UNBOUNDED_START_HOME_REPORTS),
      ...Object.entries(LATERAL_START_HOME_REPORTS),
      ...Object.entries(ALL_ACTIVITY_HOME_REPORTS),
    ])
      for (const v of versions)
        expect(savedReportCostCeiling(v.sql, key)).toBe(ANALYTICS_COST_CEILING);
    expect(
      savedReportCostCeiling('select count(*) from analytics.contribution_days', 'active-weekly'),
    ).toBe(ANALYTICS_COST_CEILING);
  });
});
