CREATE TABLE "agent_member_sends" (
	"id" uuid NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"subscription_id" text NOT NULL,
	"principal" text NOT NULL,
	"member_id" uuid NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_member_sends_workspace_id_id_pk" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "agent_member_sends" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_member_sends" ADD CONSTRAINT "agent_member_sends_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_member_sends" ADD CONSTRAINT "agent_member_sends_workspace_id_member_id_members_workspace_id_id_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_member_sends_erasure_idx" ON "agent_member_sends" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "agent_member_sends_retention_idx" ON "agent_member_sends" USING btree ("created_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_member_sends" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE agent_member_sends FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_member_sends TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, DELETE ON agent_member_sends TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT (workspace_id, id, created_at), DELETE ON agent_member_sends TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY agent_member_sends_retention ON agent_member_sends TO ocmgr_sweeper
 USING (created_at < now() - interval '7 days');
--> statement-breakpoint
-- A PERMISSIVE retention policy is ORed with tenant_isolation, so a sweeper
-- session that set app.workspace_id could delete fresh rows. These bounds AND
-- with every permissive policy, as sink_receipt_retention_bound (0092) does.
-- routine_deliveries (0196) had the same gap and is closed here.
CREATE POLICY agent_member_sends_retention_bound ON agent_member_sends AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper
 USING (created_at < now() - interval '7 days');--> statement-breakpoint
CREATE POLICY routine_deliveries_retention_bound ON routine_deliveries AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper
 USING (finished_at < now() - interval '30 days');
