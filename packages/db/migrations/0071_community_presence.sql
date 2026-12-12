CREATE TABLE "presence_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"day" date NOT NULL,
	"basis" text NOT NULL,
	"first_at" timestamp with time zone,
	"last_at" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "presence_days_key" UNIQUE("workspace_id","connection_id","identity_id","day","basis")
);
--> statement-breakpoint
ALTER TABLE "presence_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "presence_sources" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"mode" text NOT NULL,
	"host" text,
	"cursor" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "presence_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "presence_days" ADD CONSTRAINT "presence_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence_days" ADD CONSTRAINT "presence_days_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence_days" ADD CONSTRAINT "presence_days_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence_sources" ADD CONSTRAINT "presence_sources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "presence_sources" ADD CONSTRAINT "presence_sources_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "presence_days_identity_day_idx" ON "presence_days" USING btree ("workspace_id","identity_id","day");--> statement-breakpoint
CREATE INDEX "presence_days_connection_day_idx" ON "presence_days" USING btree ("workspace_id","connection_id","day");--> statement-breakpoint
CREATE INDEX "presence_sources_due_idx" ON "presence_sources" USING btree ("next_poll_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "presence_days" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE presence_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE presence_days FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON presence_sources TO ocmgr_app;
GRANT SELECT, INSERT ON presence_days TO ocmgr_app;
GRANT UPDATE(first_at,last_at) ON presence_days TO ocmgr_app;
GRANT SELECT ON presence_days TO ocmgr_redactor;
GRANT UPDATE(first_at,last_at,redacted_at) ON presence_days TO ocmgr_redactor;
CREATE POLICY presence_recovery ON presence_sources FOR SELECT TO ocmgr_sweeper USING (enabled AND mode='discourse' AND next_poll_at<=now());
GRANT SELECT(workspace_id,connection_id,next_poll_at,enabled,mode) ON presence_sources TO ocmgr_sweeper;
CREATE FUNCTION presence_days_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.basis NOT IN ('event','last_seen','daily_active') THEN RAISE EXCEPTION 'Invalid presence basis'; END IF;
 IF NOT EXISTS (SELECT 1 FROM identities WHERE id=NEW.identity_id AND connection_id=NEW.connection_id) THEN RAISE EXCEPTION 'Presence identity must belong to its connection'; END IF;
 IF NEW.redacted_at IS NULL AND (
   (NEW.basis='daily_active' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL)) OR
   (NEW.basis<>'daily_active' AND (NEW.first_at IS NULL OR NEW.last_at IS NULL)) OR
   (NEW.first_at AT TIME ZONE 'UTC')::date<>NEW.day OR (NEW.last_at AT TIME ZONE 'UTC')::date<>NEW.day OR
   NEW.first_at>NEW.last_at) THEN RAISE EXCEPTION 'Invalid daily presence bounds'; END IF;
 IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'Erased presence cannot be restored'; END IF;
 IF TG_OP='UPDATE' AND current_user='ocmgr_app' AND (NEW.first_at>OLD.first_at OR NEW.last_at<OLD.last_at) THEN RAISE EXCEPTION 'Presence bounds may only expand'; END IF;
 IF current_user='ocmgr_redactor' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'The redactor may only erase presence'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER presence_days_guard BEFORE INSERT OR UPDATE ON presence_days FOR EACH ROW EXECUTE FUNCTION presence_days_guard();
CREATE POLICY "tenant_isolation" ON "presence_sources" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);