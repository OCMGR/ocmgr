/** The analyst transaction fixes timezone to UTC, including date_trunc and interval stepping. */
export function metricBuckets(grain: 'day' | 'week' | 'month'): string {
  return `bucket_starts as (
    select generate_series(date_trunc('${grain}', $1::timestamptz), $2::timestamptz, interval '1 ${grain}')::date as period
  ), buckets as (select period from bucket_starts where period < $2::timestamptz)`;
}

/** Complete count calendars without changing the canonical recipe's population or aggregation. */
export function fillMetricBuckets(
  source: string,
  name: string,
  grain: 'day' | 'week' | 'month',
): string {
  const base = `with measured as (${source}), ${metricBuckets(grain)}`;
  switch (name) {
    case 'active_members':
      return `${base} select b.period, coalesce(m.members, 0)::int as members
        from buckets b left join measured m on m.period = b.period order by 1`;
    case 'new_members':
      return `${base}, kinds as (select 'new' as kind union all select 'returning')
        select b.period, k.kind, coalesce(m.members, 0)::int as members
        from buckets b cross join kinds k left join measured m on m.period = b.period and m.kind = k.kind order by 1, 2`;
    case 'source_mix':
    case 'activity_by_source': {
      const count = name === 'source_mix' ? 'members' : 'contributions';
      return `${base}, groups as (select distinct source from measured)
        select b.period, g.source, coalesce(m.${count}, 0)::int as ${count}
        from buckets b cross join groups g left join measured m on m.period = b.period and m.source = g.source order by 1, 2`;
    }
    case 'segment_movement':
      return `${base}, groups as (select distinct segment_id, segment_name from measured),
        kinds as (select 'entered' as kind union all select 'left')
        select g.segment_id, g.segment_name, k.kind, b.period as week, coalesce(m.members, 0)::int as members
        from buckets b cross join groups g cross join kinds k left join measured m
        on m.week = b.period and m.segment_id = g.segment_id and m.kind = k.kind order by 1, 3, 4`;
    case 'responsiveness':
      return `${base} select b.period, coalesce(m.known_threads, 0)::int as known_threads,
        coalesce(m.answered_threads, 0)::int as answered_threads, m.median_seconds as median_seconds
        from buckets b left join measured m on m.period = b.period order by 1`;
    default:
      return source;
  }
}
