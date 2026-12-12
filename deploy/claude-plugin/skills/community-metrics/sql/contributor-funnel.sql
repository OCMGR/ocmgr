with people as (
 select member_id, count(*) as events, count(distinct date_trunc('week', occurred_at)) as weeks
 from analytics.activity where not is_team and is_contribution
 and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz group by member_id
)
select count(*)::int as first, count(case when events >= 2 then 1 end)::int as second,
 count(case when weeks >= 3 then 1 end)::int as sustained from people;
