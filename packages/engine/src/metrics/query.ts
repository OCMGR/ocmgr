import { CalendarDay, postgresMicrosecondBound } from '@ocmgr/core';
import { z } from 'zod';
import { QueryInput } from '../analytics-guard.js';
import { fillMetricBuckets } from './buckets.js';
import { METRIC_RECIPES } from './recipes.js';
import { rollupMetricSql } from './rollups.js';

export const MetricName = z.enum([
  'active_members',
  'new_members',
  'activity_by_source',
  'retention',
  'reactivation',
  'responsiveness',
  'contributor_funnel',
  'organisation_coverage',
  'source_mix',
  'segment_movement',
  'event_scorecard',
]);
type Name = z.infer<typeof MetricName>;
const grains = ['day', 'week', 'month'] as const;
/** Omission means one aggregate for the whole window unless a fixed grain is listed. */
export const METRIC_OPTIONS: Record<
  Name,
  { grains: readonly string[]; groups: readonly string[] }
> = {
  active_members: { grains, groups: [] },
  new_members: { grains, groups: [] },
  activity_by_source: { grains, groups: ['source'] },
  retention: { grains: ['month'], groups: [] },
  reactivation: { grains: [], groups: [] },
  responsiveness: { grains, groups: [] },
  contributor_funnel: { grains: [], groups: [] },
  organisation_coverage: { grains: [], groups: ['organisation'] },
  source_mix: { grains, groups: ['source'] },
  segment_movement: { grains, groups: ['segment'] },
  event_scorecard: { grains: ['week'], groups: ['venue'] },
};
export const MetricInput = z
  .strictObject({
    name: MetricName,
    period: z
      .strictObject({ start: CalendarDay, end: CalendarDay })
      .describe('UTC dates: start inclusive, end exclusive; at most ten years.'),
    grain: z
      .enum(grains)
      .optional()
      .describe(
        'Omit for a period total; retention uses month, segment movement and event scorecard use week by default.',
      ),
    group_by: z
      .enum(['source', 'organisation', 'segment', 'venue'])
      .optional()
      .describe(
        'Only supported dimensions; source mix/activity always group by source, organisation coverage by organisation, movement by segment and events by venue.',
      ),
    cohort_range: z
      .enum(['window', 'all'])
      .optional()
      .describe(
        'Retention only. Default window: cohorts whose UTC first-seen month is in the selected window (including its partial first month). All includes older cohorts. Membership always uses whole calendar months.',
      ),
    team: z
      .boolean()
      .default(false)
      .describe('Include staff and classified non-person bots. Default excludes both.'),
  })
  .superRefine((input, ctx) => {
    const { start, end } = input.period;
    const years = Number(end.slice(0, 4)) - Number(start.slice(0, 4));
    // ISO month/day ordering caps a February 29 start at February 28 when
    // the anniversary year has no leap day.
    if (start >= end || years > 10 || (years === 10 && end.slice(5) > start.slice(5)))
      ctx.addIssue({
        code: 'custom',
        path: ['period'],
        message: 'Use start < end and a period of at most ten years.',
      });
    if (input.cohort_range !== undefined && input.name !== 'retention')
      ctx.addIssue({
        code: 'custom',
        path: ['cohort_range'],
        message: `${input.name} supports cohort_range: none (retention only)`,
      });
    const supports = METRIC_OPTIONS[input.name];
    for (const [field, supported] of [
      ['grain', supports.grains],
      ['group_by', supports.groups],
    ] as const) {
      const value = input[field];
      if (value !== undefined && !supported.includes(value))
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${input.name} supports ${field}: ${supported.join(', ') || 'none (omit it)'}`,
        });
    }
  });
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
function liveMetricSql(input: z.infer<typeof MetricInput>): string {
  let source: string = METRIC_RECIPES[recipeNames[input.name]].trim().replace(/;$/, '');
  const bucket = input.grain ?? (input.name === 'segment_movement' ? 'week' : undefined);
  if (input.name === 'activity_by_source') {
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
  if (input.name === 'segment_movement' && bucket)
    source = source.replace(
      "date_trunc('week', mv.at)::date as week",
      `date_trunc('${bucket}', mv.at)::date as week`,
    );
  if (input.name === 'contributor_funnel') {
    source = `with funnel as (${source}) select '≥1 event' as stage, first as members from funnel union all select '≥2 events', second from funnel union all select '≥3 weeks', sustained from funnel`;
  }
  if (bucket) source = fillMetricBuckets(source, input.name, bucket);
  return source;
}

/** SQL substitutions are closed code choices only. All caller dates remain bound parameters. */
export function metricQuery(raw: z.input<typeof MetricInput>) {
  const input = MetricInput.parse(raw);
  const { start, end } = input.period;
  let params: z.infer<typeof QueryInput>['params'] = { 1: start, 2: end };
  if (input.name === 'reactivation') {
    // The preceding period can cross into BC even when both input years are AD.
    const gap = new Date(Date.parse(start) - (Date.parse(end) - Date.parse(start)));
    const day = gap.toISOString().replace('T00:00:00.000Z', '');
    params = { 1: postgresMicrosecondBound(day, 'ceil'), 2: start, 3: end };
  }
  let source = rollupMetricSql(input) ?? liveMetricSql(input);
  if (input.team) source = source.replace(/not (?:[a-z]+\.)?is_team\b/g, 'true');
  return {
    input,
    query: QueryInput.parse({ sql: source, params, include_non_persons: input.team }),
  };
}
