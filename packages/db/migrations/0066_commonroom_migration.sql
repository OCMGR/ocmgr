CREATE TABLE "migration_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"dataset" text NOT NULL,
	"alias_key" text NOT NULL,
	"record_id" uuid NOT NULL,
	CONSTRAINT "migration_aliases_key" UNIQUE("workspace_id","run_id","dataset","alias_key")
);
--> statement-breakpoint
ALTER TABLE "migration_aliases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"dataset" text NOT NULL,
	"cursor_key" text NOT NULL,
	"digest" text NOT NULL,
	"payload" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	CONSTRAINT "migration_pages_tenant_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "migration_pages_cursor_key" UNIQUE("workspace_id","run_id","dataset","cursor_key")
);
--> statement-breakpoint
ALTER TABLE "migration_pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"dataset" text NOT NULL,
	"external_key" text NOT NULL,
	"external_id" text NOT NULL,
	"data" jsonb,
	"identity_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"detail" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "migration_records_tenant_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "migration_records_entity_key" UNIQUE("workspace_id","run_id","dataset","external_key")
);
--> statement-breakpoint
ALTER TABLE "migration_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"ingest_run_id" uuid NOT NULL,
	"source_workspace" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"inspection" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cutover" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_runs_tenant_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "migration_runs_status_check" CHECK (status in ('pending','running','ready','needs_reauth','failed','cancelled','completed'))
);
--> statement-breakpoint
ALTER TABLE "migration_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "migration_streams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"dataset" text NOT NULL,
	"transport" text NOT NULL,
	"cursor" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"total" integer,
	"retrieved" integer DEFAULT 0 NOT NULL,
	"imported" integer DEFAULT 0 NOT NULL,
	"duplicates" integer DEFAULT 0 NOT NULL,
	"rejected" integer DEFAULT 0 NOT NULL,
	"unresolved" integer DEFAULT 0 NOT NULL,
	"oldest_at" timestamp with time zone,
	"newest_at" timestamp with time zone,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "migration_streams_tenant_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "migration_streams_dataset_key" UNIQUE("workspace_id","run_id","dataset")
);
--> statement-breakpoint
ALTER TABLE "migration_streams" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "migration_aliases" ADD CONSTRAINT "migration_aliases_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_aliases" ADD CONSTRAINT "migration_aliases_workspace_id_run_id_migration_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."migration_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_aliases" ADD CONSTRAINT "migration_aliases_workspace_id_record_id_migration_records_workspace_id_id_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."migration_records"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_pages" ADD CONSTRAINT "migration_pages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_pages" ADD CONSTRAINT "migration_pages_workspace_id_run_id_migration_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."migration_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_workspace_id_run_id_migration_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."migration_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_runs" ADD CONSTRAINT "migration_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_runs" ADD CONSTRAINT "migration_runs_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_runs" ADD CONSTRAINT "migration_runs_workspace_id_ingest_run_id_ingest_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","ingest_run_id") REFERENCES "public"."ingest_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_streams" ADD CONSTRAINT "migration_streams_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_streams" ADD CONSTRAINT "migration_streams_workspace_id_run_id_migration_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."migration_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "migration_records_source_key" ON "migration_records" USING btree ("workspace_id","connection_id","dataset","external_key");--> statement-breakpoint
CREATE INDEX "migration_records_pending_idx" ON "migration_records" USING btree ("workspace_id","run_id","status","id");--> statement-breakpoint
CREATE INDEX "migration_records_identity_idx" ON "migration_records" USING btree ("workspace_id","identity_id");--> statement-breakpoint
CREATE INDEX "migration_runs_pending_idx" ON "migration_runs" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_aliases" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_pages" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_records" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_runs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_streams" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

--> statement-breakpoint
ALTER TABLE migration_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE migration_streams FORCE ROW LEVEL SECURITY;
ALTER TABLE migration_pages FORCE ROW LEVEL SECURITY;
ALTER TABLE migration_records FORCE ROW LEVEL SECURITY;
ALTER TABLE migration_aliases FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON migration_runs, migration_streams, migration_pages, migration_records, migration_aliases TO ocmgr_app;
GRANT UPDATE (status, inspection, cutover, error, lease_token, lease_until, next_attempt_at, updated_at) ON migration_runs TO ocmgr_app;
GRANT UPDATE (cursor, status, total, retrieved, imported, duplicates, rejected, unresolved, oldest_at, newest_at, warnings) ON migration_streams TO ocmgr_app;
GRANT UPDATE (applied_at) ON migration_pages TO ocmgr_app;
GRANT UPDATE (identity_id, status, detail) ON migration_records TO ocmgr_app;
GRANT SELECT (id, workspace_id, status, next_attempt_at, lease_until) ON migration_runs TO ocmgr_sweeper;
CREATE POLICY migration_recovery ON migration_runs FOR SELECT TO ocmgr_sweeper USING (true);
GRANT SELECT ON migration_records, migration_pages TO ocmgr_redactor;
GRANT UPDATE (data, redacted_at) ON migration_records TO ocmgr_redactor;
GRANT UPDATE (payload) ON migration_pages TO ocmgr_redactor;
-- Retention expires staging only; page receipts and imported source snapshots remain.
GRANT SELECT (id, workspace_id, created_at) ON migration_pages TO ocmgr_sweeper;
GRANT UPDATE (payload) ON migration_pages TO ocmgr_sweeper;
CREATE POLICY migration_page_expiry ON migration_pages FOR ALL TO ocmgr_sweeper USING (created_at < now() - interval '30 days') WITH CHECK (created_at < now() - interval '30 days');
CREATE POLICY migration_page_expiry_bound ON migration_pages AS RESTRICTIVE FOR UPDATE TO ocmgr_sweeper USING (created_at < now() - interval '30 days') WITH CHECK (created_at < now() - interval '30 days');
CREATE FUNCTION protect_migration_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL AND (NEW.data IS NOT NULL OR NEW.redacted_at IS NULL) THEN
    RAISE EXCEPTION 'redacted migration snapshot cannot be restored';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER migration_snapshot_redaction BEFORE UPDATE ON migration_records FOR EACH ROW EXECUTE FUNCTION protect_migration_snapshot();
