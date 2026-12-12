-- Populate the corrected twelve-week rollup from retained activity before switching
-- either live view. Older rollups continue to refresh during the expand phase.
-- ocmgr:lock-ok CONCURRENTLY occurs only in the stored refresh body; the index is on a new rollup.
-- Redesign B9 / ADR 0032. Keep identity/week facts private so canonical members,
-- organisation membership, team settings and erasure are resolved live. No payloads.
SELECT pg_advisory_xact_lock(20260916, 0);--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE MATERIALIZED VIEW analytics_private.contribution_weeks_v3 AS
 SELECT DISTINCT workspace_id, identity_id,
   date_trunc('week', occurred_at AT TIME ZONE 'UTC')::date AS week_start
 FROM public.activity_events
 WHERE occurred_at >= (date_trunc('week', now() AT TIME ZONE 'UTC') - interval '11 weeks') AT TIME ZONE 'UTC'
   AND occurred_at < now()
   -- NON_CONTRIBUTION_TYPES; repository contract test keeps this copy aligned.
   AND type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed');--> statement-breakpoint
CREATE UNIQUE INDEX contribution_weeks_v3_bucket_key ON analytics_private.contribution_weeks_v3(workspace_id,identity_id,week_start);--> statement-breakpoint
GRANT SELECT ON analytics_private.contribution_weeks_v3 TO ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE rollup text;
BEGIN
 PERFORM pg_advisory_xact_lock(20260916, 0);
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months','analytics_private.contribution_weeks','analytics_private.contribution_weeks_v2','analytics_private.contribution_weeks_v3'] LOOP
  IF (SELECT relispopulated FROM pg_class WHERE oid = rollup::regclass) THEN
   EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY %s', rollup);
  ELSE
   EXECUTE format('REFRESH MATERIALIZED VIEW %s', rollup);
  END IF;
 END LOOP;
END $fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics_private.organisation_activity_weeks WITH (security_barrier=true) AS
 SELECT DISTINCT om.organisation_id, r.week_start, m.member_id
 FROM analytics_private.contribution_weeks_v3 r
 JOIN public.identities i ON i.workspace_id=r.workspace_id AND i.id=r.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 JOIN public.organisation_members om ON om.member_id=m.member_id
 WHERE r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM public.audit_events e
     WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics_private.organisation_activity_weeks TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_analytics;
--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.activity WITH (security_barrier=true) AS
 SELECT a.id AS activity_id, m.member_id, analytics.mask_metadata(i.source_kind::text) AS source,
 a.connection_id, analytics.mask_metadata(a.type) AS type,
 analytics.mask_metadata(a.payload->>'title') AS title, a.occurred_at, m.is_team, m.organisation_id,
 CASE WHEN a.thread_ref IS NOT NULL THEN md5(a.connection_id::text || ':' || a.thread_ref) ELSE NULL END AS thread_id,
 a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed') AS is_contribution,
 (a.type = 'event_registered' OR (i.source_kind = 'circle' AND a.type = 'event_rsvp'
   AND coalesce(a.payload->>'rsvpStatus' = 'yes', false))) AS is_event_registration
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
