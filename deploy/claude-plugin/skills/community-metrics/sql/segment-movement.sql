-- segment_name is null for a segment deleted since; its movement still counts.
with memberships as (
 select member_id, segment_id, entered_at, left_at from analytics.segment_memberships where not is_team
), moves as (
 select s.member_id, s.segment_id, 'entered' as kind, s.entered_at as at
 from memberships s
 union all
 select s.member_id, s.segment_id, 'left' as kind, s.left_at as at
 from memberships s where s.left_at is not null
)
select mv.segment_id, sg.name as segment_name, mv.kind, date_trunc('week', mv.at)::date as week,
 count(distinct mv.member_id)::int as members
from moves mv left join analytics.segments sg on sg.segment_id = mv.segment_id
where mv.at >= $1::timestamptz and mv.at < $2::timestamptz group by 1, 2, 3, 4 order by 1, 3, 4;
