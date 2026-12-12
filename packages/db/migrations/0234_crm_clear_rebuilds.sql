CREATE TABLE "crm_clear_rebuilds" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_clear_rebuilds_workspace_id_identity_id_pk" PRIMARY KEY("workspace_id","identity_id")
);
--> statement-breakpoint
ALTER TABLE "crm_clear_rebuilds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "crm_clear_rebuilds" ADD CONSTRAINT "crm_clear_rebuilds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_clear_rebuilds" ADD CONSTRAINT "crm_clear_rebuilds_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_clear_rebuilds" ADD CONSTRAINT "crm_clear_rebuilds_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "crm_clear_rebuilds" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE crm_clear_rebuilds FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON crm_clear_rebuilds TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON crm_clear_rebuilds TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT (workspace_id) ON crm_clear_rebuilds TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY crm_clear_rebuilds_sweep ON crm_clear_rebuilds FOR SELECT TO ocmgr_sweeper USING (true);
