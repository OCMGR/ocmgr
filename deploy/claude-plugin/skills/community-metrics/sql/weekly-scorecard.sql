-- $1 = a closed week's UTC Monday (date); $2 = segment name. No row for an open week.
-- posted: recorded contributions in the week. visited: any observed presence
-- day in the week (readers; ADR 0030). active_members: posted or visited.
-- A contribution is analytics.activity.is_contribution: any activity but the
-- account and membership events listPresence also leaves out, so a channel
-- join a poll's daily refresh stamps with the ingest clock is not posting.
-- content: threads posted in the week by origin (site or slack), from the
-- thread facts a source reports (analytics.threads); for a connection no
-- source describes, first-known thread roots by source, so a workspace
-- without Tightknit still counts.
-- community_at equals created_at when a non-team account posted the root; one read
-- of the activity view, because this recipe sits close to run_query's cost ceiling.
-- registrations: a Circle RSVP change is a new row, so a flagged RSVP counts only
-- while analytics.event_rsvps says the member is still registered.
with bounds as (
 select $1::date as week, $1::timestamptz as lo, $1::timestamptz + interval '7 days' as hi
 where date_trunc('week', $1::timestamptz)::date = $1::date
 and $1::timestamptz + interval '7 days' <= now()
), described as (
 select distinct connection_id from analytics.threads where origin is not null
), roots as (
 select a.source, a.thread_id, min(a.occurred_at) as created_at,
 min(a.occurred_at) filter (where not a.is_team) as community_at
 from analytics.activity a
 where a.thread_id is not null and (a.type in ('message','topic','topic_created','question','issue','discussion','discussion_created','thread_created','vanilla.discussion.created','bettermode.post.published','gainsight-cc.question.created','gainsight-cc.conversation.created','gradual.forum_post_created')
   or (a.source = 'circle' and a.type = 'post_created')
   or (a.source = 'dev' and a.type = 'article'))
 and a.connection_id not in (select connection_id from described)
 group by a.source, a.thread_id
), content_rows as (
 select t.origin as source, count(distinct t.thread_id)::int as total
 from analytics.threads t cross join bounds b
 where t.origin is not null and not t.is_team and t.posted_at >= b.lo and t.posted_at < b.hi
 group by t.origin
 union all
 select r.source, count(*)::int from roots r cross join bounds b
 where r.created_at >= b.lo and r.created_at < b.hi and r.community_at = r.created_at
 group by r.source
), content as (
 select source, sum(total)::int as total from content_rows group by source
), event_score as (
 select e.venue, count(distinct e.event_id)::int as total,
 count(distinct case when a.is_event_registration and (a.type <> 'event_rsvp' or r.is_registered) then a.member_id else null end)::int as registrations,
 count(distinct case when a.type = 'event_attended' then a.member_id else null end)::int as attendees
 from analytics.events e cross join bounds b
 left join (
 select thread_id, member_id, type, is_event_registration from analytics.activity
 where not is_team and (is_event_registration or type = 'event_attended')
 union all
 select thread_id, member_id, 'event_attended', false from analytics.event_attendance where not is_team
) a on a.thread_id = e.thread_id
 left join analytics.event_rsvps r on r.thread_id = a.thread_id and r.member_id = a.member_id
 where e.starts_at >= b.lo and e.starts_at < b.hi and e.status = 'scheduled'
 group by e.venue
), posted as (
 select distinct a.member_id from analytics.activity a cross join bounds b
 where not a.is_team and a.occurred_at >= b.lo and a.occurred_at < b.hi
 and a.is_contribution
), visited as (
 select distinct p.member_id from analytics.presence p cross join bounds b
 where not p.is_team and p.day >= b.week and p.day < b.hi::date
), lines as (
 select 'members'::text as line, null::text as source, null::text as venue,
 count(distinct sm.member_id)::int as total, null::int as registrations,
 null::int as attendees, null::numeric as attendance_rate
 from analytics.segment_memberships sm cross join bounds b
 -- One segment's history, rather than every one: names are unique.
 where sm.segment_id = (select s.segment_id from analytics.segments s where s.name = $2)
 and not sm.is_team
 and sm.entered_at < b.hi and (sm.left_at is null or sm.left_at >= b.hi)
 union all
 select 'active_members', null::text, null::text,
 (select count(*)::int from (select member_id from posted union select member_id from visited) u),
 null::int, null::int, null::numeric
 union all
 select 'posted', null::text, null::text, (select count(*)::int from posted),
 null::int, null::int, null::numeric
 union all
 select 'visited', null::text, null::text, (select count(*)::int from visited),
 null::int, null::int, null::numeric
 union all
 select 'visited_without_posting', null::text, null::text,
 (select count(*)::int from visited v left join posted p on p.member_id = v.member_id
 where p.member_id is null),
 null::int, null::int, null::numeric
 union all
 select 'content', source, null::text, total, null::int, null::int, null::numeric from content
 union all
 select 'events', null::text, venue, total, registrations, attendees,
 attendees::numeric / nullif(registrations, 0) from event_score
)
select b.week, l.line, l.source, l.venue, l.total, l.registrations, l.attendees, l.attendance_rate
from lines l cross join bounds b order by l.line, l.source, l.venue;
