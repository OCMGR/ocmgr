CREATE TABLE "provider_workflows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"connection_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"steps" jsonb NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "provider_workflows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "community_actions" ADD COLUMN "provider_workflow_id" uuid;--> statement-breakpoint
ALTER TABLE "community_actions" ADD COLUMN "progressed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_workflows" ADD CONSTRAINT "provider_workflows_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_workflows" ADD CONSTRAINT "provider_workflows_connection_ref" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_workflow" ON "provider_workflows" USING btree ("workspace_id","connection_id","external_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "provider_workflows" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE provider_workflows FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON provider_workflows TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (name, steps, checked_at) ON provider_workflows TO ocmgr_app;
--> statement-breakpoint
-- Erasure finds a journey run by its account, not by when it was recorded.
GRANT SELECT (workspace_id, connection_id, external_id) ON provider_workflows TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT (id, workspace_id, principal, client_id, operation_key, kind) ON community_actions TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT (action_id) ON community_action_subjects TO ocmgr_redactor;
