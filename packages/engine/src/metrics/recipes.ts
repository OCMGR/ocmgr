// Canonical recipes. Regenerate the plugin copies with scripts/generate-metric-recipes.ts.
import { QUESTION_EVENT_TYPES } from '../activity-types.js';

// Only closed type inventories enter the generated SQL.
const literals = (types: Iterable<string>) =>
  [...types].map((t) => `'${t.replaceAll("'", "''")}'`).join(',');

// Union evidence before counting distinct members so repeated events, linked accounts
// and confirmations without a registration all use the same week/venue population.
const participation = `(
 select thread_id, member_id, type, is_event_registration from analytics.activity
 where not is_team and (is_event_registration or type = 'event_attended')
 union all
 select thread_id, member_id, 'event_attended', false from analytics.event_attendance where not is_team
)`;

export const METRIC_RECIPES = {
  'active-member': `select count(distinct member_id)::int as members
from analytics.activity
where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz;
`,
  'contributor-funnel': `with people as (
 select member_id, count(*) as events, count(distinct date_trunc('week', occurred_at)) as weeks
 from analytics.activity where not is_team and is_contribution
 and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz group by member_id
)
select count(*)::int as first, count(case when events >= 2 then 1 end)::int as second,
 count(case when weeks >= 3 then 1 end)::int as sustained from people;
`,
  'event-scorecard': `-- $1 inclusive start, $2 exclusive end, UTC. People count once per week/venue.
-- Venue: a Luma platform of 'unknown' is online (a link Luma does not recognise); 'missing' and undocumented values are unknown.
-- Registrations: a Circle RSVP change is a new row, so a flagged RSVP counts only while analytics.event_rsvps says the member is still registered.
with held as (
 select event_id, thread_id, date_trunc('week', starts_at)::date as week, venue
 from analytics.events
 where starts_at >= $1::timestamptz and starts_at < $2::timestamptz
 and starts_at < now() and status = 'scheduled'
), score as (
 select e.week, e.venue, count(distinct e.event_id)::int as events,
 count(distinct case when a.is_event_registration and (a.type <> 'event_rsvp' or r.is_registered) then a.member_id else null end)::int as registrations,
 count(distinct case when a.type = 'event_attended' then a.member_id else null end)::int as attendees
 from held e left join ${participation} a on a.thread_id = e.thread_id
 left join analytics.event_rsvps r on r.thread_id = a.thread_id and r.member_id = a.member_id
 group by e.week, e.venue
)
select s.week, s.venue, s.events, s.registrations, s.attendees,
 round(s.attendees::numeric / nullif(s.registrations, 0), 4)::float8 as attendance_rate
from score s order by s.week, s.venue;
`,
  'new-vs-returning': `with active as (
 select distinct member_id from analytics.activity
 where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
)
select case when m.first_seen >= $1::timestamptz then 'new' else 'returning' end as kind,
 count(*)::int as members
from active a join analytics.members m on m.member_id = a.member_id
group by 1 order by 1;
`,
  'organisation-coverage': `with active as (
 select distinct member_id from analytics.activity where not is_team and is_contribution
 and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
)
select m.organisation_id, o.name, count(*)::int as members, count(a.member_id)::int as active_members
from analytics.members m left join analytics.organisations o on o.organisation_id = m.organisation_id
left join active a on a.member_id = m.member_id where not m.is_team
group by m.organisation_id, o.name order by active_members desc, m.organisation_id;
`,
  reactivated: `with current_people as (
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
`,
  responsiveness: `with starts as (
 select thread_id, min(occurred_at) as started_at from analytics.activity
 where not is_team and thread_id is not null and is_thread_post group by thread_id
), replies as (
 select s.thread_id, s.started_at, min(a.occurred_at) as replied_at
 from starts s left join analytics.activity a
 on a.thread_id = s.thread_id and a.is_team and a.is_thread_post and a.type <> 'thread_created' and a.occurred_at > s.started_at
 and a.occurred_at < $2::timestamptz
 where s.started_at >= $1::timestamptz and s.started_at < $2::timestamptz
 group by s.thread_id, s.started_at
)
select count(*)::int as known_threads, count(replied_at)::int as answered_threads,
 percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds
from replies;
`,
  'retention-cohort': `-- $1 = the activity month's first day (date). Active means at least one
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
`,
  'segment-movement': `-- segment_name is null for a segment deleted since; its movement still counts.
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
`,
  'source-mix': `select source, count(distinct member_id)::int as members from analytics.activity
where not is_team and is_contribution and occurred_at >= $1::timestamptz and occurred_at < $2::timestamptz
group by source order by source;
`,
  'weekly-scorecard': `-- $1 = a closed week's UTC Monday (date); $2 = segment name. No row for an open week.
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
 where a.thread_id is not null and (a.type in (${literals(QUESTION_EVENT_TYPES)})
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
 left join ${participation} a on a.thread_id = e.thread_id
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
`,
} as const;
