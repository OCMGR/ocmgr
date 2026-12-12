-- $1 = the activity month's first day (date). Active means at least one
-- contribution (analytics.activity.is_contribution) in that UTC month.
with cohorts as (
 select member_id, date_trunc('month', first_seen)::date as cohort
 from analytics.members where not is_team and first_seen < $1::date + interval '1 month'
), active as (
 select distinct member_id from analytics.activity
 where not is_team and is_contribution
 and occurred_at >= $1::date::timestamptz and occurred_at < ($1::date + interval '1 month')::timestamptz
)
select c.cohort, count(*)::int as cohort_members, count(a.member_id)::int as active_members,
 round(100.0 * count(a.member_id) / count(*), 1)::float8 as retained_percent
from cohorts c left join active a on a.member_id = c.member_id
group by 1 order by 1;
