CREATE TABLE "event_rsvp_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"ingest_run_id" uuid NOT NULL,
	"thread_ref" text,
	"rsvp_status" text,
	"basis" text,
	"observed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"redacted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "event_rsvp_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "event_rsvp_observations" ADD CONSTRAINT "event_rsvp_observations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_rsvp_observations" ADD CONSTRAINT "event_rsvp_observations_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_rsvp_observations" ADD CONSTRAINT "event_rsvp_observations_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_rsvp_observations" ADD CONSTRAINT "event_rsvp_observations_workspace_id_ingest_run_id_ingest_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","ingest_run_id") REFERENCES "public"."ingest_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_rsvp_observations_thread_idx" ON "event_rsvp_observations" USING btree ("workspace_id","connection_id","thread_ref","identity_id") WHERE "event_rsvp_observations"."redacted_at" is null;--> statement-breakpoint
CREATE INDEX "event_rsvp_observations_identity_idx" ON "event_rsvp_observations" USING btree ("workspace_id","identity_id") WHERE "event_rsvp_observations"."redacted_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "event_rsvp_observations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE event_rsvp_observations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON event_rsvp_observations TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON event_rsvp_observations TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (thread_ref, rsvp_status, basis, observed_at, redacted_at) ON event_rsvp_observations TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT ON event_rsvp_observations TO ocmgr_analytics;--> statement-breakpoint
CREATE TRIGGER event_rsvp_observations_no_delete BEFORE DELETE ON event_rsvp_observations FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION event_rsvp_observations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND (NOT EXISTS (SELECT 1 FROM identities WHERE id=NEW.identity_id AND connection_id=NEW.connection_id) OR
     NOT EXISTS (SELECT 1 FROM ingest_runs WHERE id=NEW.ingest_run_id AND connection_id=NEW.connection_id)) THEN
    RAISE EXCEPTION 'An RSVP observation''s identity and run must belong to its connection';
  END IF;
  IF TG_OP='UPDATE' AND (current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'RSVP observations are immutable except for one erasure';
  END IF;
  IF current_user='ocmgr_redactor' THEN
    IF NEW.thread_ref IS NOT NULL OR NEW.rsvp_status IS NOT NULL OR NEW.basis IS NOT NULL
      OR NEW.observed_at IS NOT NULL OR NEW.redacted_at IS NULL THEN
      RAISE EXCEPTION 'The redactor may only erase an RSVP observation';
    END IF;
  ELSE
    IF NEW.redacted_at IS NOT NULL OR NEW.thread_ref IS NULL OR NEW.thread_ref = ''
      OR NEW.rsvp_status IS NULL OR NEW.rsvp_status = '' OR NEW.observed_at IS NULL
      OR NEW.basis NOT IN ('circle_roster_absent', 'circle_roster_listed') OR NEW.basis IS NULL THEN
      RAISE EXCEPTION 'An RSVP observation requires a thread, a status, a time and a basis';
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER event_rsvp_observations_guard BEFORE INSERT OR UPDATE ON event_rsvp_observations FOR EACH ROW EXECUTE FUNCTION event_rsvp_observations_guard();--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
-- One row per member per Circle event. Each account's latest answer decides, in the
-- order OCMGR observed it, because Circle's rsvp_date need not change with the answer.
-- A row with no status says nothing, and only one page's own rows fall back on the
-- source's time. A member counts while any of their accounts' latest answers is yes.
CREATE VIEW analytics.event_rsvps WITH (security_barrier=true) AS
 WITH answers AS (
  SELECT a.connection_id, a.identity_id, a.thread_ref, a.payload->>'rsvpStatus' AS rsvp_status,
   a.created_at AS observed_at, 0 AS precedence, a.occurred_at, a.id
  FROM public.activity_events a
  JOIN public.identities ai ON ai.id=a.identity_id
  WHERE a.type='event_rsvp' AND ai.source_kind='circle' AND a.thread_ref IS NOT NULL
   AND a.payload->>'rsvpStatus' IS NOT NULL
  UNION ALL
  SELECT o.connection_id, o.identity_id, o.thread_ref, o.rsvp_status,
   o.observed_at, 1, NULL::timestamptz, o.id
  FROM public.event_rsvp_observations o
  WHERE o.redacted_at IS NULL
 ), latest AS (
  SELECT DISTINCT ON (connection_id, thread_ref, identity_id)
   connection_id, identity_id, thread_ref, rsvp_status, observed_at
  FROM answers
  ORDER BY connection_id, thread_ref, identity_id, observed_at DESC, precedence DESC,
   occurred_at DESC NULLS LAST, (rsvp_status = 'yes') DESC, id DESC
 )
 SELECT md5(l.connection_id::text || ':' || l.thread_ref) AS thread_id, l.connection_id,
  m.member_id, m.is_team, bool_or(l.rsvp_status = 'yes') AS is_registered,
  max(l.observed_at) AS observed_at
 FROM latest l
 JOIN public.identities i ON i.id=l.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text)
 GROUP BY l.connection_id, l.thread_ref, m.member_id, m.is_team;--> statement-breakpoint
GRANT SELECT ON analytics.event_rsvps TO ocmgr_analyst;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
