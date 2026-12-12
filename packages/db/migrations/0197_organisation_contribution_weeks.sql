-- ocmgr:lock-ok CONCURRENTLY occurs only in the stored refresh body; the index is on a new rollup.
-- Redesign B9 / ADR 0032. Keep identity/week facts private so canonical members,
-- organisation membership, team settings and erasure are resolved live. No payloads.
SELECT pg_advisory_xact_lock(20260916, 0);--> statement-breakpoint
GRANT SELECT (type) ON public.activity_events TO ocmgr_sweeper;--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE MATERIALIZED VIEW analytics_private.contribution_weeks AS
 SELECT DISTINCT workspace_id, identity_id,
   date_trunc('week', occurred_at AT TIME ZONE 'UTC')::date AS week_start
 FROM public.activity_events
 WHERE occurred_at >= (date_trunc('week', now() AT TIME ZONE 'UTC') - interval '11 weeks') AT TIME ZONE 'UTC'
   AND occurred_at < now()
   -- NON_CONTRIBUTION_TYPES; repository contract test keeps this copy aligned.
   AND type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created');--> statement-breakpoint
CREATE UNIQUE INDEX contribution_weeks_bucket_key ON analytics_private.contribution_weeks(workspace_id,identity_id,week_start);--> statement-breakpoint
GRANT SELECT ON analytics_private.contribution_weeks TO ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE rollup text;
BEGIN
 PERFORM pg_advisory_xact_lock(20260916, 0);
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months','analytics_private.contribution_weeks'] LOOP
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
CREATE VIEW analytics_private.organisation_activity_weeks WITH (security_barrier=true) AS
 SELECT DISTINCT om.organisation_id, r.week_start, m.member_id
 FROM analytics_private.contribution_weeks r
 JOIN public.identities i ON i.workspace_id=r.workspace_id AND i.id=r.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 JOIN public.organisation_members om ON om.member_id=m.member_id
 WHERE r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM public.audit_events e
     WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics_private.organisation_activity_weeks TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_analytics;
