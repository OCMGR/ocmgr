import type { z } from 'zod';
import type { MetricInput } from './query.js';

/** Rollup strategy shared by saved reports and get_metric.
 * - `analytics.contribution_days` holds one row per account and UTC day with the
 *   day's first and last contribution. A row has a contribution in [lo, hi) iff
 *   `last_at >= lo and first_at < hi`, provided lo and hi fall on different UTC
 *   days, since then no row's day holds both bounds. A window inside one UTC day
 *   reads `analytics.activity` instead; the other branch is a one-time filter
 *   and never runs.
 * - A thread's first non-team post is the least of its non-team accounts'
 *   first posts (`analytics.thread_firsts.first_post_at`). It starts in [lo, hi) iff one of
 *   those is in [lo, hi) and none is before lo, so the candidates are the
 *   rows from lo (an index range on `first_post_at`) whose least is before hi, and
 *   earlier rows are restricted to the candidate IDs in one array subquery.
 *   Deduplicated earlier IDs are anti-joined to candidates. Both reads use the
 *   view so dirty keys are recounted whole and erasure, twins, bots and current
 *   membership still apply. The one-sided range avoids near-empty estimates
 *   for a two-sided dirty aggregate; the set-based earlier read avoids
 *   a correlated probe per candidate. Inside the view, fenced primary-key
 *   lookups resolve live identity/member data without letting skewed tenant
 *   estimates reverse the joins into repeated population or rollup scans.
 *   Earlier means strictly before lo; starts include lo, exclude hi.
 *   Team replies come after a start inside the window, so are read only there.
 *   Starts and replies meet in one timeline rather than a join: a rollup
 *   refreshed since it was last analyzed can be estimated at one row, and a
 *   nested loop would then evaluate the activity view once per thread.
 *
 * Bounds are CASE, not coalesce, so they reach the indexes inside the security
 * barrier views (see `metricReportSql`). The analyst transaction runs in UTC, so
 * `::date` and `date_trunc` on a day are UTC.
 */
const LO = '$1::timestamptz';
const HI = '$2::timestamptz';
type Grain = 'day' | 'week' | 'month';

// One-sided candidate range avoids poor aggregate estimates on dirty rollups.
// Restrict the earlier read to a single candidate set, not a correlated probe.
const threadReplies = `with candidates as (
 select thread_id, min(first_post_at) as started_at from analytics.thread_firsts
 where not is_team and first_post_at >= ${LO} group by thread_id having min(first_post_at) < ${HI}
), earlier as (
 select distinct p.thread_id from analytics.thread_firsts p
 where not p.is_team and p.first_post_at < ${LO}
 and p.thread_id = any(array(select c.thread_id from candidates c))
), starts as (
 select c.thread_id, c.started_at from candidates c
 left join earlier e on e.thread_id = c.thread_id
 where e.thread_id is null
), timeline as (
 select thread_id, started_at as at, true as is_start from starts
 union all
 select thread_id, occurred_at, false from analytics.activity
 where is_team and thread_id is not null and is_thread_post and type <> 'thread_created'
 and occurred_at >= ${LO} and occurred_at < ${HI}
), marked as (
 select thread_id, at, is_start,
 max(case when is_start then at end) over (partition by thread_id) as started_at
 from timeline
), replies as (
 select thread_id, started_at, min(case when not is_start and at > started_at then at end) as replied_at
 from marked where started_at >= ${LO} and started_at < ${HI}
 group by thread_id, started_at
)`;

/** Contribution days with a contribution in [lo, hi), for windows crossing a UTC midnight. */
const daysIn = (lo: string) => `not is_team and ${lo}::date < ${HI}::date
 and day >= ${lo}::date and day <= ${HI}::date and last_at >= ${lo} and first_at < ${HI}`;
/** The same contributions read live, for a window inside one UTC day. */
const activityIn = (lo: string, a = '') => `not ${a}is_team and ${a}is_contribution
 and ${lo}::date >= ${HI}::date and ${a}occurred_at >= ${lo} and ${a}occurred_at < ${HI}`;
const calendar = (grain: Grain, lo: string, as: string) => `bucket_starts as (
 select generate_series(date_trunc('${grain}', ${lo}), ${HI}, interval '1 ${grain}')::date as ${as}
), buckets as (select ${as} from bucket_starts where ${as} < ${HI})`;

/**
 * Day rows answer existence, not event counts at partial-day bounds. Keep the
 * funnel and activity_by_source live. For existence metrics, different UTC
 * days guarantee that one day never contains both bounds; the complementary
 * live branch handles same-day saved-report windows exactly. MetricInput itself
 * accepts only UTC dates, including one-day periods, so all its grains are exact.
 */
export function rollupMetricSql(input: z.infer<typeof MetricInput>): string | undefined {
  const grain = input.grain;
  switch (input.name) {
    case 'active_members':
      if (grain)
        return `with picked as (
 select date_trunc('${grain}', day)::date as period, member_id from analytics.contribution_days
 where ${daysIn(LO)}
 union all
 select date_trunc('${grain}', occurred_at)::date, member_id from analytics.activity
 where ${activityIn(LO)}
), measured as (
 select period, count(distinct member_id)::int as members from picked group by 1
), ${calendar(grain, LO, 'period')}
select b.period, coalesce(m.members, 0)::int as members
from buckets b left join measured m on m.period = b.period order by 1`;
      return `with picked as (
 select member_id from analytics.contribution_days where ${daysIn(LO)}
 union all
 select member_id from analytics.activity where ${activityIn(LO)}
)
select count(distinct member_id)::int as members from picked`;
    case 'new_members':
      if (grain)
        return `with picked as (
 select date_trunc('${grain}', day)::date as period, member_id, first_seen from analytics.contribution_days
 where ${daysIn(LO)}
 union all
 select date_trunc('${grain}', a.occurred_at)::date, a.member_id, m.first_seen
 from analytics.activity a join analytics.members m on m.member_id = a.member_id
 where ${activityIn(LO, 'a.')}
), active as (
 select distinct period, member_id, first_seen from picked
), measured as (
 select period, case when first_seen >= greatest(period, ${LO}) then 'new' else 'returning' end as kind,
 count(*)::int as members
 from active group by 1, 2
), ${calendar(grain, LO, 'period')}, kinds as (select 'new' as kind union all select 'returning')
select b.period, k.kind, coalesce(m.members, 0)::int as members
from buckets b cross join kinds k left join measured m on m.period = b.period and m.kind = k.kind order by 1, 2`;
      return `with picked as (
 select member_id, first_seen from analytics.contribution_days where ${daysIn(LO)}
 union all
 select a.member_id, m.first_seen from analytics.activity a
 join analytics.members m on m.member_id = a.member_id where ${activityIn(LO, 'a.')}
), active as (select distinct member_id, first_seen from picked)
select case when first_seen >= ${LO} then 'new' else 'returning' end as kind,
 count(*)::int as members from active group by 1 order by 1`;
    case 'source_mix':
      if (!grain)
        return `with picked as (
 select source, member_id from analytics.contribution_days
 where ${daysIn(LO)}
 union all
 select source, member_id from analytics.activity
 where ${activityIn(LO)}
)
select source, count(distinct member_id)::int as members from picked
group by source order by source`;
      return `with picked as (
 select date_trunc('${grain}', day)::date as period, source, member_id from analytics.contribution_days
 where ${daysIn(LO)}
 union all
 select date_trunc('${grain}', occurred_at)::date, source, member_id from analytics.activity
 where ${activityIn(LO)}
), measured as (
 select period, source, count(distinct member_id)::int as members from picked group by 1, 2
), ${calendar(grain, LO, 'period')}, groups as (select distinct source from measured)
select b.period, g.source, coalesce(m.members, 0)::int as members
from buckets b cross join groups g left join measured m on m.period = b.period and m.source = g.source order by 1, 2`;
    case 'responsiveness':
      if (grain)
        return `${threadReplies}, measured as (
 select date_trunc('${grain}', started_at)::date as period, count(*)::int as known_threads,
 count(replied_at)::int as answered_threads,
 percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds
 from replies group by 1
), ${calendar(grain, LO, 'period')}
select b.period, coalesce(m.known_threads, 0)::int as known_threads,
 coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds as median_seconds
from buckets b left join measured m on m.period = b.period order by 1`;
      return `${threadReplies}
select count(*)::int as known_threads, count(replied_at)::int as answered_threads,
 percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds
from replies`;
    case 'retention':
      return `with ${calendar('month', LO, 'period')}, months as (
 select period as month from buckets where period <= now()
), cohorts as (
 select member_id, date_trunc('month', first_seen)::date as cohort, periods.month
 from analytics.members cross join months periods
 where not is_team and first_seen < periods.month + interval '1 month'
${input.cohort_range === 'all' ? '' : ` and first_seen >= date_trunc('month', ${LO})`}
), picked as (
 select date_trunc('month', day)::date as month, member_id from analytics.contribution_days
 where ${daysIn(LO)}
 union all
 select date_trunc('month', occurred_at)::date, member_id from analytics.activity
 where ${activityIn(LO)}
), active as (
 select distinct member_id, month from picked
)
select c.cohort, c.month::date as month, count(*)::int as cohort_members, count(a.member_id)::int as active_members,
 round(100.0 * count(a.member_id) / count(*), 1)::float8 as retained_percent
from cohorts c left join active a on a.member_id = c.member_id and a.month = c.month
group by 1, 2 order by 1, 2`;
    default:
      return undefined;
  }
}
