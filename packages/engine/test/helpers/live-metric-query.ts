// Frozen live-activity compiler from 85aff9fea: independent result oracle for the rollup compiler.
import type { z } from 'zod';
import { QueryInput } from '../../src/analytics-guard.js';
import { fillMetricBuckets, metricBuckets } from '../../src/metrics/buckets.js';
import { MetricInput } from '../../src/metrics/query.js';
import { METRIC_RECIPES } from '../../src/metrics/recipes.js';

const recipeNames = {
  active_members: 'active-member',
  new_members: 'new-vs-returning',
  activity_by_source: 'source-mix',
  retention: 'retention-cohort',
  reactivation: 'reactivated',
  responsiveness: 'responsiveness',
  contributor_funnel: 'contributor-funnel',
  organisation_coverage: 'organisation-coverage',
  source_mix: 'source-mix',
  segment_movement: 'segment-movement',
  event_scorecard: 'event-scorecard',
} as const;
/** SQL substitutions are closed code choices only. All caller dates remain bound parameters. */
export function liveMetricQuery(raw: z.input<typeof MetricInput>) {
  const input = MetricInput.parse(raw);
  const { start, end } = input.period;
  let source: string = METRIC_RECIPES[recipeNames[input.name]].trim().replace(/;$/, '');
  let params: z.infer<typeof QueryInput>['params'] = { 1: start, 2: end };
  const bucket = input.grain ?? (input.name === 'segment_movement' ? 'week' : undefined);
  if (input.name === 'reactivation') {
    const gap = new Date(Date.parse(start) - (Date.parse(end) - Date.parse(start)))
      .toISOString()
      .slice(0, 10);
    params = { 1: gap, 2: start, 3: end };
  }
  if (input.name === 'active_members' && bucket) {
    source = `${source.replace(
      'select count',
      `select date_trunc('${bucket}', occurred_at)::date as period, count`,
    )} group by 1 order by 1`;
  }
  if (input.name === 'source_mix' || input.name === 'activity_by_source') {
    if (input.name === 'activity_by_source')
      source = source.replace(
        'count(distinct member_id)::int as members',
        'count(*)::int as contributions',
      );
    if (bucket)
      source = source
        .replace(
          'select source,',
          `select date_trunc('${bucket}', occurred_at)::date as period, source,`,
        )
        .replace('group by source order by source', 'group by 1, 2 order by 1, 2');
  }
  if (input.name === 'new_members' && bucket) {
    source = source
      .replace(
        'select distinct member_id from',
        `select distinct member_id, date_trunc('${bucket}', occurred_at)::date as period from`,
      )
      .replace('select case', 'select a.period, case')
      .replace(
        'm.first_seen >= $1::timestamptz',
        'm.first_seen >= greatest(a.period, $1::timestamptz)',
      )
      .replace('group by 1 order by 1', 'group by 1, 2 order by 1, 2');
  }
  if (input.name === 'responsiveness' && bucket) {
    source = `${source.replace(
      'select count(*)::int as known_threads',
      `select date_trunc('${bucket}', started_at)::date as period, count(*)::int as known_threads`,
    )} group by 1 order by 1`;
  }
  if (input.name === 'segment_movement' && bucket)
    source = source.replace(
      "date_trunc('week', mv.at)::date as week",
      `date_trunc('${bucket}', mv.at)::date as week`,
    );
  if (input.name === 'contributor_funnel') {
    source = `with funnel as (${source}) select '≥1 event' as stage, first as members from funnel union all select '≥2 events', second from funnel union all select '≥3 weeks', sustained from funnel`;
  }
  if (input.name === 'retention') {
    // Expand the canonical single-month recipe without restating its cohort,
    // contribution or denominator definitions. This is also the skill's SQL.
    const monthly = source
      .slice(source.indexOf('with ') + 5)
      .replace('as cohort', 'as cohort, periods.month')
      .replace(
        'from analytics.members where',
        'from analytics.members cross join months periods where',
      )
      .replace(
        "first_seen < $1::date + interval '1 month'",
        "first_seen < periods.month + interval '1 month'" +
          (input.cohort_range === 'all'
            ? ''
            : " and first_seen >= date_trunc('month', $1::timestamptz)"),
      )
      .replace(
        'select distinct member_id from',
        "select distinct member_id, date_trunc('month', occurred_at)::date as month from",
      )
      .replace('$1::date::timestamptz', '$1::timestamptz')
      .replace("($1::date + interval '1 month')::timestamptz", '$2::timestamptz')
      .replace('select c.cohort,', 'select c.cohort, c.month::date as month,')
      .replace('a.member_id = c.member_id', 'a.member_id = c.member_id and a.month = c.month')
      .replace('group by 1 order by 1', 'group by 1, 2 order by 1, 2');
    source = `with ${metricBuckets('month')}, months as (
      select period as month from buckets where period <= now()
    ), ${monthly}`;
  }
  if (bucket) source = fillMetricBuckets(source, input.name, bucket);
  if (input.team) source = source.replace(/not (?:[a-z]+\.)?is_team\b/g, 'true');
  return {
    input,
    query: QueryInput.parse({ sql: source, params, include_non_persons: input.team }),
  };
}
