CREATE TABLE "mcp_event_deliveries" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"principal" text NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "mcp_event_deliveries_workspace_id_event_id_principal_pk" PRIMARY KEY("workspace_id","event_id","principal")
);
--> statement-breakpoint
ALTER TABLE "mcp_event_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD COLUMN "client_id" text;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD COLUMN "verification_hash" text;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD COLUMN "actor_client" text;--> statement-breakpoint
ALTER TABLE "mcp_event_deliveries" ADD CONSTRAINT "mcp_event_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_event_deliveries_pending_idx" ON "mcp_event_deliveries" USING btree ("workspace_id","published_at","event_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_event_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE mcp_event_deliveries FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON mcp_event_deliveries TO ocmgr_app;
GRANT SELECT (workspace_id) ON mcp_subscriptions TO ocmgr_sweeper;
GRANT SELECT (workspace_id, event_id, principal, published_at) ON mcp_event_deliveries TO ocmgr_sweeper;

--> statement-breakpoint
-- ADR 0041: discover only subscription workspaces and durable delivery identities.
CREATE POLICY mcp_subscription_sweep ON mcp_subscriptions FOR SELECT TO ocmgr_sweeper USING (true);
CREATE POLICY mcp_delivery_sweep ON mcp_event_deliveries FOR SELECT TO ocmgr_sweeper USING (true);
