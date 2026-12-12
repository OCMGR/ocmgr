with active as (
 select distinct member_id from analytics.activity
 where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
)
select case when m.first_seen >= $1::timestamptz then 'new' else 'returning' end as kind,
 count(*)::int as members
from active a join analytics.members m on m.member_id = a.member_id
group by 1 order by 1;
