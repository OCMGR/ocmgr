CREATE TABLE "data_checks" (
	"workspace_id" uuid PRIMARY KEY DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"broken" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "data_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "data_checks" ADD CONSTRAINT "data_checks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "data_checks" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE data_checks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON data_checks TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (checked_at, broken) ON data_checks TO ocmgr_app;
