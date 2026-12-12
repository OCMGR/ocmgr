-- Circle yes RSVPs count as registrations without changing immutable activity types.
-- Preserve 0212's masking before caller expressions, along with the existing
-- security barrier, owner, grants and erased-twin exclusion. thread_id is a hash.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.activity WITH (security_barrier=true) AS
 SELECT a.id AS activity_id, m.member_id, analytics.mask_metadata(i.source_kind::text) AS source,
 a.connection_id, analytics.mask_metadata(a.type) AS type,
 analytics.mask_metadata(a.payload->>'title') AS title, a.occurred_at, m.is_team, m.organisation_id,
 CASE WHEN a.thread_ref IS NOT NULL THEN md5(a.connection_id::text || ':' || a.thread_ref) ELSE NULL END AS thread_id,
 a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created') AS is_contribution,
 (a.type = 'event_registered' OR (i.source_kind = 'circle' AND a.type = 'event_rsvp'
   AND coalesce(a.payload->>'rsvpStatus' = 'yes', false))) AS is_event_registration
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
