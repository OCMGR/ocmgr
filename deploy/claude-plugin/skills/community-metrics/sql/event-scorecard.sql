-- $1 inclusive start, $2 exclusive end, UTC. People count once per week/venue.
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
 from held e left join (
 select thread_id, member_id, type, is_event_registration from analytics.activity
 where not is_team and (is_event_registration or type = 'event_attended')
 union all
 select thread_id, member_id, 'event_attended', false from analytics.event_attendance where not is_team
) a on a.thread_id = e.thread_id
 left join analytics.event_rsvps r on r.thread_id = a.thread_id and r.member_id = a.member_id
 group by e.week, e.venue
)
select s.week, s.venue, s.events, s.registrations, s.attendees,
 round(s.attendees::numeric / nullif(s.registrations, 0), 4)::float8 as attendance_rate
from score s order by s.week, s.venue;
