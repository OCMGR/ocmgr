CREATE TABLE "attendance_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"ingest_run_id" uuid NOT NULL,
	"event_id" text,
	"space_id" text,
	"observed_at" timestamp with time zone,
	"occurred_at" timestamp with time zone,
	"basis" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"redacted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "attendance_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_observations" ADD CONSTRAINT "attendance_observations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_observations" ADD CONSTRAINT "attendance_observations_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_observations" ADD CONSTRAINT "attendance_observations_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_observations" ADD CONSTRAINT "attendance_observations_workspace_id_ingest_run_id_ingest_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","ingest_run_id") REFERENCES "public"."ingest_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_observations_source_key" ON "attendance_observations" USING btree ("workspace_id","connection_id","event_id","identity_id");--> statement-breakpoint
CREATE INDEX "attendance_observations_event_idx" ON "attendance_observations" USING btree ("workspace_id","connection_id","event_id","id") WHERE "attendance_observations"."redacted_at" is null;--> statement-breakpoint
CREATE INDEX "attendance_observations_identity_idx" ON "attendance_observations" USING btree ("workspace_id","identity_id") WHERE "attendance_observations"."redacted_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attendance_observations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE attendance_observations FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON attendance_observations TO ocmgr_app;
GRANT SELECT ON attendance_observations TO ocmgr_redactor;
GRANT UPDATE(event_id, space_id, observed_at, occurred_at, basis, redacted_at) ON attendance_observations TO ocmgr_redactor;
CREATE TRIGGER attendance_observations_no_delete BEFORE DELETE ON attendance_observations FOR EACH ROW EXECUTE FUNCTION history_immutable();
CREATE FUNCTION attendance_observations_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' AND (NOT EXISTS (SELECT 1 FROM identities WHERE id=NEW.identity_id AND connection_id=NEW.connection_id) OR
     NOT EXISTS (SELECT 1 FROM ingest_runs WHERE id=NEW.ingest_run_id AND connection_id=NEW.connection_id) OR
     NOT EXISTS (SELECT 1 FROM connections WHERE id=NEW.connection_id AND kind='circle')) THEN
    RAISE EXCEPTION 'Attendance identity and run must belong to the Circle connection';
  END IF;
  IF TG_OP='UPDATE' AND (current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Attendance observations are immutable except for one erasure';
  END IF;
  IF current_user='ocmgr_redactor' THEN
    IF NEW.event_id IS NOT NULL OR NEW.space_id IS NOT NULL OR NEW.observed_at IS NOT NULL
      OR NEW.occurred_at IS NOT NULL OR NEW.basis IS NOT NULL OR NEW.redacted_at IS NULL THEN
      RAISE EXCEPTION 'The redactor may only erase attendance';
    END IF;
  ELSE
    IF NEW.redacted_at IS NOT NULL OR NEW.event_id IS NULL OR NEW.event_id = ''
      OR NEW.space_id IS NULL OR NEW.space_id = '' OR NEW.observed_at IS NULL
      OR NEW.observed_at > clock_timestamp() OR NEW.occurred_at IS NOT NULL
      OR NEW.basis IS DISTINCT FROM 'circle_attended_live_event_workflow' THEN
      RAISE EXCEPTION 'Attendance requires valid source bindings and observation metadata';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attendance_observations_guard BEFORE INSERT OR UPDATE ON attendance_observations FOR EACH ROW EXECUTE FUNCTION attendance_observations_guard();
