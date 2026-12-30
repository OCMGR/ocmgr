import { chartStyle } from '@ocmgr/chart-theme';
import type { TenantDb } from '@ocmgr/db';
import { z } from 'zod';
import { runQuery } from '../analytics.js';
import { QueryInput, QueryResult } from '../analytics-guard.js';
import { ChartStyleOutput } from '../charts.js';
import { MetricInput, MetricName, metricQuery } from './query.js';

export { METRIC_OPTIONS, MetricInput, MetricName, metricQuery } from './query.js';

type Name = z.infer<typeof MetricName>;

export const MetricOutput = QueryResult.extend({
  columns: z.array(
    z.object({ name: z.string(), type: z.string(), unit: z.string(), label: z.string() }),
  ),
  definition: z.string(),
  notes: z.array(z.string()),
  name: MetricName,
  period: MetricInput.shape.period,
  team: z.boolean(),
  params: QueryInput.shape.params,
  chart_style: ChartStyleOutput,
});
export const METRIC_DEFINITIONS: Record<Name, string> = {
  active_members: 'Distinct canonical people with at least one contribution in the period.',
  new_members:
    'Active people split by first_seen within the period or bucket and before it; joining alone is not activity.',
  activity_by_source:
    'Recorded contributions per source in the period, excluding channel joins and account lifecycle events.',
  retention:
    'First-seen UTC month defines the whole cohort; retention is its people active in each selected UTC month, including zero-activity cohorts.',
  reactivation:
    'Active in this period after a whole inactive prior period of equal duration and at least one contribution before the gap; new arrivals cannot reactivate.',
  responsiveness:
    'Median seconds from the first eligible conversation post in each known thread to its first later team reply; only answered threads enter the median, and coverage is reported.',
  contributor_funnel:
    'People with at least one contribution, at least two contributions, and contributions in at least three distinct UTC weeks in the period.',
  organisation_coverage:
    'All eligible people grouped by derived organisation, including an unknown bucket, with active counts for the period.',
  source_mix:
    'Distinct active people per source; a person on two sources counts in both, so these counts are not additive.',
  segment_movement:
    'Distinct eligible people entering or leaving each segment in a UTC bucket; repeated transitions of the same kind count once.',
  event_scorecard:
    'Held events and distinct registered and attending people within each UTC week and venue, including zero-registration events.',
};
function columnMeta(name: string) {
  const unit = /percent$/.test(name)
    ? 'percent'
    : /rate$/.test(name)
      ? 'ratio'
      : /seconds$/.test(name)
        ? 'seconds'
        : /members$/.test(name) || ['registrations', 'attendees'].includes(name)
          ? 'people'
          : /threads$/.test(name)
            ? 'threads'
            : ['events', 'contributions'].includes(name)
              ? 'events'
              : ['period', 'week', 'month', 'cohort'].includes(name)
                ? 'UTC date'
                : 'category';
  return { unit, label: name.replaceAll('_', ' ') };
}
export async function getMetricWithQuery(
  execute: (
    query: z.infer<typeof QueryInput>,
    options: { metric: z.input<typeof MetricInput> },
  ) => Promise<z.infer<typeof QueryResult>>,
  raw: z.input<typeof MetricInput>,
): Promise<z.infer<typeof MetricOutput>> {
  const { input, query } = metricQuery(raw);
  const result = await execute(query, { metric: input });
  const notes = [
    input.team
      ? 'Staff and classified non-person bots included.'
      : 'Staff and classified non-person bots excluded.',
    'UTC dates; start inclusive and end exclusive. First seen is first observed by connected sources, not lifetime join date.',
  ];
  if (
    (input.grain || input.name === 'segment_movement') &&
    !['retention', 'event_scorecard'].includes(input.name)
  )
    notes.push(
      'Boundary buckets may be partial. Time-grain counts include zero buckets; medians without answers stay null. Source and segment groups are those present in the window; new/returning and entered/left include both categories.',
    );
  if (input.name === 'source_mix')
    notes.push('Source counts are not additive; source means connector kind, not connection.');
  if (input.name === 'retention')
    notes.push(
      'Current month in progress; future cells omitted. Partial boundary months count contributions only inside the requested period; cohort membership uses whole calendar months.',
    );
  if (input.name === 'retention')
    notes.push(
      input.cohort_range === 'all'
        ? 'All historical cohorts included.'
        : 'Only cohorts starting within the selected calendar-month window; use cohort_range=all to include older cohorts.',
    );
  if (input.name === 'responsiveness')
    notes.push(
      'Responsiveness covers answered threads only; unknown threads omitted, unanswered threads have no response time. Replies stop at the exclusive end. Team replies remain staff-only even when team=true includes all thread starters.',
    );
  if (input.name === 'organisation_coverage')
    notes.push(
      'Organisation assignment is derived; multiple organisations select the lowest UUID. Null organisation is unknown. Coverage is members outside unknown divided by all members.',
    );
  if (input.name === 'reactivation')
    notes.push('The preceding gap has the same number of UTC days as the requested period.');
  if (input.name === 'event_scorecard')
    notes.push(
      'Circle attendance counts workflow confirmations and may be incomplete. Cumulative observed registrations and attendance; cancelled/future events omitted. Luma joined_link is a click, not confirmed participation. People count once per week/venue; no registrations means null rate.',
    );
  if (result.truncated)
    notes.push(
      'Result truncated by the analyst row or byte cap; narrow the period before charting.',
    );
  return {
    ...result,
    columns: result.columns.map((c) => ({ ...c, ...columnMeta(c.name) })),
    definition: METRIC_DEFINITIONS[input.name],
    notes,
    name: input.name,
    period: input.period,
    team: input.team,
    params: query.params,
    chart_style: chartStyle(),
  };
}
export function getMetric(db: TenantDb, workspaceId: string, raw: z.input<typeof MetricInput>) {
  return getMetricWithQuery((query, options) => runQuery(db, workspaceId, query, options), raw);
}
