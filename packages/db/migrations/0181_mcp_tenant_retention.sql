CREATE TABLE "mcp_principal_tenants" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"principal" text NOT NULL,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_principal_tenants_workspace_id_principal_pk" PRIMARY KEY("workspace_id","principal")
);
--> statement-breakpoint
ALTER TABLE "mcp_principal_tenants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_principal_tenants" ADD CONSTRAINT "mcp_principal_tenants_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_principal_tenants" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE mcp_principal_tenants FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_principal_tenants TO ocmgr_app;
GRANT SELECT (workspace_id) ON mcp_principal_tenants TO ocmgr_sweeper;
CREATE POLICY mcp_principal_sweep ON mcp_principal_tenants FOR SELECT TO ocmgr_sweeper USING (true);
-- Existing tenants, including cancelled subscriptions with delivery receipts.
DO $$
DECLARE workspace_ids uuid[]; ws uuid;
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  FOREACH ws IN ARRAY workspace_ids LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    INSERT INTO mcp_principal_tenants (workspace_id, principal)
    SELECT workspace_id, principal FROM mcp_subscriptions
    UNION SELECT workspace_id, principal FROM mcp_event_deliveries
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.workspace_id', '', true);
END $$;
GRANT DELETE ON mcp_event_deliveries TO ocmgr_sweeper;
CREATE POLICY mcp_delivery_retention ON mcp_event_deliveries FOR DELETE TO ocmgr_sweeper
USING (published_at < now() - interval '30 days');
