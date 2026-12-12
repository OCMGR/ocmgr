with active as (
 select distinct member_id from analytics.activity where not is_team and is_contribution
 and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
)
select m.organisation_id, o.name, count(*)::int as members, count(a.member_id)::int as active_members
from analytics.members m left join analytics.organisations o on o.organisation_id = m.organisation_id
left join active a on a.member_id = m.member_id where not m.is_team
group by m.organisation_id, o.name order by active_members desc, m.organisation_id;
