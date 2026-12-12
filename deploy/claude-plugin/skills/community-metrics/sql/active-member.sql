select count(distinct member_id)::int as members
from analytics.activity
where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz;
