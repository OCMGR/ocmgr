import { metricQuery } from './query.js';

/** Saved reports supply rolling defaults for the same bound UTC period. */
type ReportMetric = {
  name:
    | 'active_members'
    | 'new_members'
    | 'source_mix'
    | 'contributor_funnel'
    | 'responsiveness'
    | 'retention';
  grain?: 'week' | 'month';
  cohort_range?: 'window' | 'all';
  window: '12_weeks' | '6_months' | '90_days';
  shape?: 'week' | 'month' | 'reply_hours' | 'cohort_age' | 'sources_desc';
};
export const HOME_METRICS = {
  'active-weekly': { name: 'active_members', grain: 'week', window: '12_weeks', shape: 'week' },
  'new-vs-returning': { name: 'new_members', grain: 'month', window: '6_months', shape: 'month' },
  'source-mix': { name: 'source_mix', window: '90_days', shape: 'sources_desc' },
  'contributor-funnel': { name: 'contributor_funnel', window: '90_days' },
  responsiveness: {
    name: 'responsiveness',
    grain: 'week',
    window: '12_weeks',
    shape: 'reply_hours',
  },
  'retention-cohorts': {
    name: 'retention',
    cohort_range: 'window',
    grain: 'month',
    window: '6_months',
    shape: 'cohort_age',
  },
} as const satisfies Record<string, ReportMetric>;

export const REPORT_WINDOW_START = {
  '12_weeks': "now() - interval '12 weeks'",
  '6_months': "date_trunc('month', now()) - interval '5 months'",
  '90_days': "now() - interval '90 days'",
} as const;

/** Presentation only: no population, contribution, cohort or response definitions here. */
export function metricReportSql({ window, shape, ...metric }: ReportMetric): string {
  // These metrics compile dates to placeholders only. The sample period validates
  // the options; saved $1/$2 (or their rolling fallbacks) determine the actual window.
  let source = metricQuery({
    ...metric,
    period: { start: '2000-01-01', end: '2000-02-01' },
  }).query.sql;
  const start = REPORT_WINDOW_START[window];
  // CASE, not coalesce: analytics.activity is a security-barrier view, and
  // Postgres moves a filter inside one only when it can prove the filter leaks
  // nothing. It cannot prove that of coalesce, so a coalesce bound would read
  // the workspace's whole history through the view before the date filter
  // applied; a CASE bound reaches the activity index instead.
  source = source
    .replaceAll(
      '$1::timestamptz',
      `(case when $1::timestamptz is null then ${start} else $1::timestamptz end)`,
    )
    .replaceAll(
      '$2::timestamptz',
      '(case when $2::timestamptz is null then now() else $2::timestamptz end)',
    );
  if (shape === 'week' || shape === 'reply_hours') source = source.replace(/\bperiod\b/g, 'week');
  if (shape === 'month') source = source.replace(/\bperiod\b/g, 'month');
  if (shape === 'reply_hours')
    source = source.replace(
      'm.median_seconds as median_seconds',
      'm.median_seconds / 3600 as median_hours',
    );
  if (shape === 'cohort_age')
    source = source.replace(
      'c.month::date as month',
      '((extract(year from c.month) - extract(year from c.cohort)) * 12 + extract(month from c.month) - extract(month from c.cohort))::int as month_number',
    );
  if (shape === 'sources_desc')
    source = source.replace('order by source', 'order by members desc, source');
  return source;
}
