with current_people as (
 select distinct member_id from analytics.activity
 where not is_team and is_contribution and occurred_at >= $2::timestamptz and occurred_at < $3::timestamptz
), gap as (
 select distinct member_id from analytics.activity
 where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
), prior as (
 select distinct member_id from analytics.activity where not is_team and is_contribution and occurred_at < $1::timestamptz
)
select count(*)::int as members from current_people c
join prior p on p.member_id = c.member_id
left join gap g on g.member_id = c.member_id where g.member_id is null;
