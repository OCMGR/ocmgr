CREATE TABLE "ingest_run_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"group_key" text NOT NULL,
	"kind" "ingest_run_kind" NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ingest_run_groups_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "ingest_run_groups_key" UNIQUE("workspace_id","connection_id","group_key")
);
--> statement-breakpoint
ALTER TABLE "ingest_run_groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ingest_runs" ADD COLUMN "walk_id" uuid;--> statement-breakpoint
ALTER TABLE "ingest_runs" ADD COLUMN "history_group_id" uuid;--> statement-breakpoint
ALTER TABLE "ingest_run_groups" ADD CONSTRAINT "ingest_run_groups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_run_groups" ADD CONSTRAINT "ingest_run_groups_connection_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingest_run_groups_page_idx" ON "ingest_run_groups" USING btree ("workspace_id","connection_id","started_at","id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ingest_run_groups" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE ingest_run_groups FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ingest_run_groups TO ocmgr_app;
--> statement-breakpoint
-- Runs inserted by old binaries also acquire a group. Upsert serializes a
-- webhook day's first receipt (and concurrent pages of the same walk).
-- Invoker rights retain the caller's tenant boundary; no SECURITY DEFINER.
CREATE FUNCTION assign_ingest_run_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE key text;
BEGIN
  key := CASE WHEN NEW.kind = 'webhook'
    THEN 'webhook:' || to_char(NEW.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
    WHEN NEW.walk_id IS NOT NULL THEN NEW.kind::text || ':walk:' || NEW.walk_id::text
    ELSE 'run:' || NEW.id::text END;
  INSERT INTO ingest_run_groups (id, workspace_id, connection_id, group_key, kind, started_at)
  VALUES (NEW.id, NEW.workspace_id, NEW.connection_id, key, NEW.kind, NEW.started_at)
  ON CONFLICT (workspace_id, connection_id, group_key) DO UPDATE
    SET started_at = least(ingest_run_groups.started_at, EXCLUDED.started_at)
  RETURNING id INTO NEW.history_group_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ingest_run_group BEFORE INSERT ON ingest_runs
FOR EACH ROW EXECUTE FUNCTION assign_ingest_run_group();
