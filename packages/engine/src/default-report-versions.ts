/** Frozen shipped SQL, used to recognize untouched saved reports for upgrades and captions. */
export const PRE_SHARED_HOME_REPORTS = {
  'active-weekly': [
    {
      sql: "with bounds as (select coalesce($1::timestamptz, now() - interval '12 weeks') as lo, coalesce($2::timestamptz, now()) as hi),\ndigits as (select 0 as n union all select 1 union all select 2 union all select 3 union all select 4\nunion all select 5 union all select 6 union all select 7 union all select 8 union all select 9),\nweeks as (select date_trunc('week', lo) + (t.n * 10 + d.n) * interval '1 week' as week\nfrom bounds cross join digits d cross join digits t\nwhere date_trunc('week', lo) + (t.n * 10 + d.n) * interval '1 week' < hi),\ncounts as (select date_trunc('week', occurred_at) as week, count(distinct member_id)::int as members\nfrom analytics.activity cross join bounds\nwhere not is_team and is_contribution and occurred_at >= lo and occurred_at < hi group by 1)\nselect w.week::date as week, coalesce(c.members, 0)::int as members\nfrom (select week from weeks union select week from counts) w left join counts c on c.week = w.week\norder by 1",
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. A week without contributions is 0.',
    },
  ],
  responsiveness: [
    {
      sql: "with bounds as (select coalesce($1::timestamptz, now() - interval '12 weeks') as lo, coalesce($2::timestamptz, now()) as hi), starts as (\nselect thread_id, min(occurred_at) as started_at from analytics.activity\nwhere not is_team and thread_id is not null group by thread_id\n), replies as (\nselect s.thread_id, s.started_at, min(a.occurred_at) as replied_at\nfrom starts s cross join bounds left join analytics.activity a\non a.thread_id = s.thread_id and a.is_team and a.occurred_at > s.started_at and a.occurred_at < hi\nwhere s.started_at >= lo and s.started_at < hi group by s.thread_id, s.started_at)\nselect date_trunc('week', started_at)::date as week, count(*)::int as known_threads,\ncount(replied_at)::int as answered_threads,\npercentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) / 3600 as median_hours\nfrom replies group by 1 order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
  'retention-cohorts': [
    {
      sql: "with bounds as (select coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') as lo, coalesce($2::timestamptz, now()) as hi),\n offsets as (select 0 as n union all select 1 union all select 2 union all select 3 union all select 4 union all select 5),\n cohorts as (select m.member_id, date_trunc('month', m.first_seen)::date as cohort\n from analytics.members m cross join bounds where not m.is_team and m.first_seen >= lo and m.first_seen < hi),\n active as (select distinct member_id, date_trunc('month', occurred_at)::date as month\n from analytics.activity cross join bounds where not is_team and is_contribution and occurred_at >= lo and occurred_at < hi)\n select c.cohort, o.n as month_number, count(*)::int as cohort_members, count(a.member_id)::int as active_members,\n round(100.0 * count(a.member_id) / count(*), 1) as retained_percent\n from cohorts c cross join offsets o cross join bounds\n left join active a on a.member_id = c.member_id and a.month = c.cohort + o.n * interval '1 month'\n where c.cohort + o.n * interval '1 month' < hi\n group by c.cohort, o.n order by c.cohort, o.n",
      description:
        'Six first-seen monthly cohorts by six months of activity; denominator includes inactive non-team people. Current month is in progress; future cells are blank.',
    },
  ],
};

/** Shipped defaults with incomplete calendars and unrestricted cohorts. */
export const FIRST_SHARED_HOME_REPORTS = {
  'active-weekly': [
    {
      sql: "select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members\nfrom analytics.activity\nwhere not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, now() - interval '12 weeks') and occurred_at < coalesce($2::timestamptz, now()) group by 1 order by 1",
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. Weeks without contributions have no row; staff and classified bots are excluded.',
    },
  ],
  'new-vs-returning': [
    {
      sql: "with active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect a.month, case when m.first_seen >= a.month then 'new' else 'returning' end as kind,\n count(*)::int as members\nfrom active a join analytics.members m on m.member_id = a.member_id\ngroup by 1, 2 order by 1, 2",
      description:
        'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    },
  ],
  responsiveness: [
    {
      sql: "with starts as (\n select thread_id, min(occurred_at) as started_at from analytics.activity\n where not is_team and thread_id is not null group by thread_id\n), replies as (\n select s.thread_id, s.started_at, min(a.occurred_at) as replied_at\n from starts s left join analytics.activity a\n on a.thread_id = s.thread_id and a.is_team and a.occurred_at > s.started_at\n and a.occurred_at < coalesce($2::timestamptz, now())\n where s.started_at >= coalesce($1::timestamptz, now() - interval '12 weeks') and s.started_at < coalesce($2::timestamptz, now())\n group by s.thread_id, s.started_at\n)\nselect date_trunc('week', started_at)::date as week, count(*)::int as known_threads, count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) / 3600 as median_hours\nfrom replies group by 1 order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. Only answered threads enter the median; no answer means null. Classified bots are excluded.',
    },
  ],
  'retention-cohorts': [
    {
      sql: "with digits as (select 0 as n union all select 1 union all select 2 union all select 3 union all select 4 union all select 5 union all select 6 union all select 7 union all select 8 union all select 9), months as (\n      select date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')) + (a.n * 100 + b.n * 10 + c.n) * interval '1 month' as month\n      from digits a cross join digits b cross join digits c\n      where date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')) + (a.n * 100 + b.n * 10 + c.n) * interval '1 month' < coalesce($2::timestamptz, now())\n      and date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')) + (a.n * 100 + b.n * 10 + c.n) * interval '1 month' <= now()\n    ), cohorts as (\n select member_id, date_trunc('month', first_seen)::date as cohort, periods.month\n from analytics.members cross join months periods where not is_team and first_seen < periods.month + interval '1 month' and first_seen < coalesce($2::timestamptz, now())\n), active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution\n and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect c.cohort, ((extract(year from c.month) - extract(year from c.cohort)) * 12 + extract(month from c.month) - extract(month from c.cohort))::int as month_number, count(*)::int as cohort_members, count(a.member_id)::int as active_members,\n round(100.0 * count(a.member_id) / count(*), 1) as retained_percent\nfrom cohorts c left join active a on a.member_id = c.member_id and a.month = c.month\ngroup by 1, 2 order by 1, 2",
      description:
        'All first-seen monthly cohorts across the last six calendar months of activity; denominator includes inactive community members, excluding staff and classified bots. Current month is in progress; future cells are blank.',
    },
  ],
};

/** Shipped defaults with retained_percent represented as numeric text. */
export const NUMERIC_TEXT_HOME_REPORTS = {
  'retention-cohorts': [
    {
      sql: "with bucket_starts as (\n    select generate_series(date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')), coalesce($2::timestamptz, now()), interval '1 month')::date as period\n  ), buckets as (select period from bucket_starts where period < coalesce($2::timestamptz, now())), months as (\n      select period as month from buckets where period <= now()\n    ), cohorts as (\n select member_id, date_trunc('month', first_seen)::date as cohort, periods.month\n from analytics.members cross join months periods where not is_team and first_seen < periods.month + interval '1 month' and first_seen >= date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months'))\n), active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution\n and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect c.cohort, ((extract(year from c.month) - extract(year from c.cohort)) * 12 + extract(month from c.month) - extract(month from c.cohort))::int as month_number, count(*)::int as cohort_members, count(a.member_id)::int as active_members,\n round(100.0 * count(a.member_id) / count(*), 1) as retained_percent\nfrom cohorts c left join active a on a.member_id = c.member_id and a.month = c.month\ngroup by 1, 2 order by 1, 2",
      description:
        'Cohorts starting in the last six calendar months; whole cohorts include inactive members, excluding staff and bots. Current month is in progress; future cells are blank.',
    },
  ],
};

/** Shipped descriptions that exceed the chart header's two-line word budget. */
export const VERBOSE_HOME_DESCRIPTIONS: Record<string, string> = {
  responsiveness:
    'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. Only answered threads enter the median; quiet weeks have zero thread counts and a null median. Classified bots are excluded.',
  'retention-cohorts':
    'Cohorts starting within the last six calendar months of activity; denominator includes inactive community members, excluding staff and classified bots. Current month is in progress; future cells are blank.',
};

/** The first zero-filled calendar still classified the partial first month from day one. */
export const MONTH_START_HOME_REPORTS = {
  'new-vs-returning': [
    {
      sql: "with measured as (with active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect a.month, case when m.first_seen >= a.month then 'new' else 'returning' end as kind,\n count(*)::int as members\nfrom active a join analytics.members m on m.member_id = a.member_id\ngroup by 1, 2 order by 1, 2), bucket_starts as (\n    select generate_series(date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')), coalesce($2::timestamptz, now()), interval '1 month')::date as month\n  ), buckets as (select month from bucket_starts where month < coalesce($2::timestamptz, now())), kinds as (select 'new' as kind union all select 'returning')\n        select b.month, k.kind, coalesce(m.members, 0)::int as members\n        from buckets b cross join kinds k left join measured m on m.month = b.month and m.kind = k.kind order by 1, 2",
      description:
        'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    },
  ],
};

/** Shipped defaults with COALESCE bounds, which prevent pushdown to the activity index. */
export const COALESCE_BOUND_HOME_REPORTS = {
  'active-weekly': [
    {
      sql: "with measured as (select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members\nfrom analytics.activity\nwhere not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, now() - interval '12 weeks') and occurred_at < coalesce($2::timestamptz, now()) group by 1 order by 1), bucket_starts as (\n    select generate_series(date_trunc('week', coalesce($1::timestamptz, now() - interval '12 weeks')), coalesce($2::timestamptz, now()), interval '1 week')::date as week\n  ), buckets as (select week from bucket_starts where week < coalesce($2::timestamptz, now())) select b.week, coalesce(m.members, 0)::int as members\n        from buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. Weeks without contributions are 0; staff and classified bots are excluded.',
    },
  ],
  'new-vs-returning': [
    {
      sql: "with measured as (with active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect a.month, case when m.first_seen >= greatest(a.month, coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')) then 'new' else 'returning' end as kind,\n count(*)::int as members\nfrom active a join analytics.members m on m.member_id = a.member_id\ngroup by 1, 2 order by 1, 2), bucket_starts as (\n    select generate_series(date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')), coalesce($2::timestamptz, now()), interval '1 month')::date as month\n  ), buckets as (select month from bucket_starts where month < coalesce($2::timestamptz, now())), kinds as (select 'new' as kind union all select 'returning')\n        select b.month, k.kind, coalesce(m.members, 0)::int as members\n        from buckets b cross join kinds k left join measured m on m.month = b.month and m.kind = k.kind order by 1, 2",
      description:
        'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    },
  ],
  'source-mix': [
    {
      sql: "select source, count(distinct member_id)::int as members from analytics.activity\nwhere not is_team and is_contribution and occurred_at >= coalesce($1::timestamptz, now() - interval '90 days') and occurred_at < coalesce($2::timestamptz, now())\ngroup by source order by members desc, source",
      description:
        'Distinct active non-team people per source over 90 days; people on multiple sources count in each, so counts are not additive.',
    },
  ],
  'contributor-funnel': [
    {
      sql: "with funnel as (with people as (\n select member_id, count(*) as events, count(distinct date_trunc('week', occurred_at)) as weeks\n from analytics.activity where not is_team and is_contribution\n and occurred_at >= coalesce($1::timestamptz, now() - interval '90 days') and occurred_at < coalesce($2::timestamptz, now()) group by member_id\n)\nselect count(*)::int as first, count(case when events >= 2 then 1 end)::int as second,\n count(case when weeks >= 3 then 1 end)::int as sustained from people) select '≥1 event' as stage, first as members from funnel union all select '≥2 events', second from funnel union all select '≥3 weeks', sustained from funnel",
      description:
        'Non-team contributors with at least one event, two events, or three distinct active weeks over 90 days; sustained means three weeks.',
    },
  ],
  responsiveness: [
    {
      sql: "with measured as (with starts as (\n select thread_id, min(occurred_at) as started_at from analytics.activity\n where not is_team and thread_id is not null group by thread_id\n), replies as (\n select s.thread_id, s.started_at, min(a.occurred_at) as replied_at\n from starts s left join analytics.activity a\n on a.thread_id = s.thread_id and a.is_team and a.occurred_at > s.started_at\n and a.occurred_at < coalesce($2::timestamptz, now())\n where s.started_at >= coalesce($1::timestamptz, now() - interval '12 weeks') and s.started_at < coalesce($2::timestamptz, now())\n group by s.thread_id, s.started_at\n)\nselect date_trunc('week', started_at)::date as week, count(*)::int as known_threads, count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds\nfrom replies group by 1 order by 1), bucket_starts as (\n    select generate_series(date_trunc('week', coalesce($1::timestamptz, now() - interval '12 weeks')), coalesce($2::timestamptz, now()), interval '1 week')::date as week\n  ), buckets as (select week from bucket_starts where week < coalesce($2::timestamptz, now())) select b.week, coalesce(m.known_threads, 0)::int as known_threads,\n        coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds / 3600 as median_hours\n        from buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
  'retention-cohorts': [
    {
      sql: "with bucket_starts as (\n    select generate_series(date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months')), coalesce($2::timestamptz, now()), interval '1 month')::date as period\n  ), buckets as (select period from bucket_starts where period < coalesce($2::timestamptz, now())), months as (\n      select period as month from buckets where period <= now()\n    ), cohorts as (\n select member_id, date_trunc('month', first_seen)::date as cohort, periods.month\n from analytics.members cross join months periods where not is_team and first_seen < periods.month + interval '1 month' and first_seen >= date_trunc('month', coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months'))\n), active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution\n and occurred_at >= coalesce($1::timestamptz, date_trunc('month', now()) - interval '5 months') and occurred_at < coalesce($2::timestamptz, now())\n)\nselect c.cohort, ((extract(year from c.month) - extract(year from c.cohort)) * 12 + extract(month from c.month) - extract(month from c.cohort))::int as month_number, count(*)::int as cohort_members, count(a.member_id)::int as active_members,\n round(100.0 * count(a.member_id) / count(*), 1)::float8 as retained_percent\nfrom cohorts c left join active a on a.member_id = c.member_id and a.month = c.month\ngroup by 1, 2 order by 1, 2",
      description:
        'Cohorts starting in the last six calendar months; whole cohorts include inactive members, excluding staff and bots. Current month is in progress; future cells are blank.',
    },
  ],
};

/** Shipped defaults that read analytics.activity for every period, before the contribution rollups. */
export const LIVE_ACTIVITY_HOME_REPORTS = {
  'active-weekly': [
    {
      sql: "with measured as (select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members\nfrom analytics.activity\nwhere not is_team and is_contribution and occurred_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end) group by 1 order by 1), bucket_starts as (\n    select generate_series(date_trunc('week', (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 week')::date as week\n  ), buckets as (select week from bucket_starts where week < (case when $2::timestamptz is null then now() else $2::timestamptz end)) select b.week, coalesce(m.members, 0)::int as members\n        from buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. Weeks without contributions are 0; staff and classified bots are excluded.',
    },
  ],
  'new-vs-returning': [
    {
      sql: "with measured as (with active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution and occurred_at >= (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n)\nselect a.month, case when m.first_seen >= greatest(a.month, (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end)) then 'new' else 'returning' end as kind,\n count(*)::int as members\nfrom active a join analytics.members m on m.member_id = a.member_id\ngroup by 1, 2 order by 1, 2), bucket_starts as (\n    select generate_series(date_trunc('month', (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 month')::date as month\n  ), buckets as (select month from bucket_starts where month < (case when $2::timestamptz is null then now() else $2::timestamptz end)), kinds as (select 'new' as kind union all select 'returning')\n        select b.month, k.kind, coalesce(m.members, 0)::int as members\n        from buckets b cross join kinds k left join measured m on m.month = b.month and m.kind = k.kind order by 1, 2",
      description:
        'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    },
  ],
  'source-mix': [
    {
      sql: "select source, count(distinct member_id)::int as members from analytics.activity\nwhere not is_team and is_contribution and occurred_at >= (case when $1::timestamptz is null then now() - interval '90 days' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\ngroup by source order by members desc, source",
      description:
        'Distinct active non-team people per source over 90 days; people on multiple sources count in each, so counts are not additive.',
    },
  ],
  responsiveness: [
    {
      sql: "with measured as (with starts as (\n select thread_id, min(occurred_at) as started_at from analytics.activity\n where not is_team and thread_id is not null group by thread_id\n), replies as (\n select s.thread_id, s.started_at, min(a.occurred_at) as replied_at\n from starts s left join analytics.activity a\n on a.thread_id = s.thread_id and a.is_team and a.occurred_at > s.started_at\n and a.occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n where s.started_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and s.started_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n group by s.thread_id, s.started_at\n)\nselect date_trunc('week', started_at)::date as week, count(*)::int as known_threads, count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds\nfrom replies group by 1 order by 1), bucket_starts as (\n    select generate_series(date_trunc('week', (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 week')::date as week\n  ), buckets as (select week from bucket_starts where week < (case when $2::timestamptz is null then now() else $2::timestamptz end)) select b.week, coalesce(m.known_threads, 0)::int as known_threads,\n        coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds / 3600 as median_hours\n        from buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
  'retention-cohorts': [
    {
      sql: "with bucket_starts as (\n    select generate_series(date_trunc('month', (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 month')::date as period\n  ), buckets as (select period from bucket_starts where period < (case when $2::timestamptz is null then now() else $2::timestamptz end)), months as (\n      select period as month from buckets where period <= now()\n    ), cohorts as (\n select member_id, date_trunc('month', first_seen)::date as cohort, periods.month\n from analytics.members cross join months periods where not is_team and first_seen < periods.month + interval '1 month' and first_seen >= date_trunc('month', (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end))\n), active as (\n select distinct member_id, date_trunc('month', occurred_at)::date as month from analytics.activity\n where not is_team and is_contribution\n and occurred_at >= (case when $1::timestamptz is null then date_trunc('month', now()) - interval '5 months' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n)\nselect c.cohort, ((extract(year from c.month) - extract(year from c.cohort)) * 12 + extract(month from c.month) - extract(month from c.cohort))::int as month_number, count(*)::int as cohort_members, count(a.member_id)::int as active_members,\n round(100.0 * count(a.member_id) / count(*), 1)::float8 as retained_percent\nfrom cohorts c left join active a on a.member_id = c.member_id and a.month = c.month\ngroup by 1, 2 order by 1, 2",
      description:
        'Cohorts starting in the last six calendar months; whole cohorts include inactive members, excluding staff and bots. Current month is in progress; future cells are blank.',
    },
  ],
};

/** Shipped responsiveness that aggregated every thread's start before keeping the window's (P10). */
export const UNBOUNDED_START_HOME_REPORTS = {
  responsiveness: [
    {
      sql: "with starts as (\n select thread_id, min(first_at) as started_at from analytics.thread_firsts\n where not is_team and first_at < (case when $2::timestamptz is null then now() else $2::timestamptz end) group by thread_id\n), timeline as (\n select thread_id, started_at as at, true as is_start from starts\n union all\n select thread_id, occurred_at, false from analytics.activity\n where is_team and thread_id is not null\n and occurred_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n), marked as (\n select thread_id, at, is_start,\n max(case when is_start then at end) over (partition by thread_id) as started_at\n from timeline\n), replies as (\n select thread_id, started_at, min(case when not is_start and at > started_at then at end) as replied_at\n from marked where started_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and started_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n group by thread_id, started_at\n), measured as (\n select date_trunc('week', started_at)::date as week, count(*)::int as known_threads,\n count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds\n from replies group by 1\n), bucket_starts as (\n select generate_series(date_trunc('week', (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 week')::date as week\n), buckets as (select week from bucket_starts where week < (case when $2::timestamptz is null then now() else $2::timestamptz end))\nselect b.week, coalesce(m.known_threads, 0)::int as known_threads,\n coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds / 3600 as median_hours\nfrom buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
};

/** Exact shipped LATERAL responsiveness text, before the set-based probe. */
export const LATERAL_START_HOME_REPORTS = {
  responsiveness: [
    {
      sql: "with candidates as (\n select thread_id, min(first_at) as started_at from analytics.thread_firsts\n where not is_team and first_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) group by thread_id having min(first_at) < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n), starts as (\n select c.thread_id, c.started_at from candidates c\n left join lateral (select true as found from analytics.thread_firsts p\n where p.thread_id = c.thread_id and not p.is_team and p.first_at < (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) limit 1) earlier on true\n where earlier.found is null\n), timeline as (\n select thread_id, started_at as at, true as is_start from starts\n union all\n select thread_id, occurred_at, false from analytics.activity\n where is_team and thread_id is not null\n and occurred_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n), marked as (\n select thread_id, at, is_start,\n max(case when is_start then at end) over (partition by thread_id) as started_at\n from timeline\n), replies as (\n select thread_id, started_at, min(case when not is_start and at > started_at then at end) as replied_at\n from marked where started_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and started_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n group by thread_id, started_at\n), measured as (\n select date_trunc('week', started_at)::date as week, count(*)::int as known_threads,\n count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds\n from replies group by 1\n), bucket_starts as (\n select generate_series(date_trunc('week', (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 week')::date as week\n), buckets as (select week from bucket_starts where week < (case when $2::timestamptz is null then now() else $2::timestamptz end))\nselect b.week, coalesce(m.known_threads, 0)::int as known_threads,\n coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds / 3600 as median_hours\nfrom buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
};

// Last default that counted passive and event activity in response times.
export const ALL_ACTIVITY_HOME_REPORTS = {
  responsiveness: [
    {
      sql: "with candidates as (\n select thread_id, min(first_at) as started_at from analytics.thread_firsts\n where not is_team and first_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) group by thread_id having min(first_at) < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n), earlier as (\n select distinct p.thread_id from analytics.thread_firsts p\n where not p.is_team and p.first_at < (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)\n and p.thread_id = any(array(select c.thread_id from candidates c))\n), starts as (\n select c.thread_id, c.started_at from candidates c\n left join earlier e on e.thread_id = c.thread_id\n where e.thread_id is null\n), timeline as (\n select thread_id, started_at as at, true as is_start from starts\n union all\n select thread_id, occurred_at, false from analytics.activity\n where is_team and thread_id is not null\n and occurred_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and occurred_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n), marked as (\n select thread_id, at, is_start,\n max(case when is_start then at end) over (partition by thread_id) as started_at\n from timeline\n), replies as (\n select thread_id, started_at, min(case when not is_start and at > started_at then at end) as replied_at\n from marked where started_at >= (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end) and started_at < (case when $2::timestamptz is null then now() else $2::timestamptz end)\n group by thread_id, started_at\n), measured as (\n select date_trunc('week', started_at)::date as week, count(*)::int as known_threads,\n count(replied_at)::int as answered_threads,\n percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds\n from replies group by 1\n), bucket_starts as (\n select generate_series(date_trunc('week', (case when $1::timestamptz is null then now() - interval '12 weeks' else $1::timestamptz end)), (case when $2::timestamptz is null then now() else $2::timestamptz end), interval '1 week')::date as week\n), buckets as (select week from bucket_starts where week < (case when $2::timestamptz is null then now() else $2::timestamptz end))\nselect b.week, coalesce(m.known_threads, 0)::int as known_threads,\n coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds / 3600 as median_hours\nfrom buckets b left join measured m on m.week = b.week order by 1",
      description:
        'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    },
  ],
};

const window = (span: string) =>
  `bounds as (select coalesce($1::timestamptz, now() - interval '${span}') as lo, coalesce($2::timestamptz, now()) as hi)`;

/**
 * Earlier shipped versions of a default, byte for byte. Restore moves a default
 * still holding one of these to the current definition: nobody edited it, so
 * nobody's work changes. A default whose SQL anybody touched is left alone.
 */
export const SUPERSEDED: Record<string, { sql: string; description: string }[]> = {
  ...PRE_SHARED_HOME_REPORTS,
  'active-weekly': [
    ...PRE_SHARED_HOME_REPORTS['active-weekly'],
    {
      // Shipped SQL that omits quiet weeks rather than filling them with 0.
      sql: `with ${window('12 weeks')}
select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members
from analytics.activity cross join bounds
where not is_team and is_contribution and occurred_at >= lo and occurred_at < hi group by 1 order by 1`,
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks.',
    },
  ],
};

for (const [key, versions] of [
  ...Object.entries(FIRST_SHARED_HOME_REPORTS),
  ...Object.entries(NUMERIC_TEXT_HOME_REPORTS),
  ...Object.entries(MONTH_START_HOME_REPORTS),
  ...Object.entries(COALESCE_BOUND_HOME_REPORTS),
  ...Object.entries(LIVE_ACTIVITY_HOME_REPORTS),
  ...Object.entries(UNBOUNDED_START_HOME_REPORTS),
  ...Object.entries(LATERAL_START_HOME_REPORTS),
  ...Object.entries(ALL_ACTIVITY_HOME_REPORTS),
])
  SUPERSEDED[key] = [...(SUPERSEDED[key] ?? []), ...versions];
