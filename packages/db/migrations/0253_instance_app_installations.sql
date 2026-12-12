CREATE TABLE "instance_app_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"tenant_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "instance_app_installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "instance_app_installations" ADD CONSTRAINT "instance_app_installations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_app_installations" ADD CONSTRAINT "instance_app_installations_connection_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "instance_app_installations_live_key" ON "instance_app_installations" USING btree ("kind","tenant_id") WHERE released_at is null;--> statement-breakpoint
CREATE INDEX "instance_app_installations_connection_idx" ON "instance_app_installations" USING btree ("workspace_id","connection_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "instance_app_installations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE instance_app_installations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON instance_app_installations TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (released_at) ON instance_app_installations TO ocmgr_app;--> statement-breakpoint
-- Released, never deleted: the row is the record of which workspace held a
-- provider tenant and when it stopped.
CREATE TRIGGER instance_app_installations_no_delete BEFORE DELETE ON instance_app_installations FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER instance_app_installations_no_truncate BEFORE TRUNCATE ON instance_app_installations FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
-- The pre-tenant lookup (ADR 0026, 2026-11-12 amendment). An instance app's
-- webhook names a provider tenant, not a workspace, so intake reads through
-- ocmgr_sweeper like the per-connection native webhooks (migration 0060):
-- column-scoped, and nothing about the tenant beyond which connection holds it.
GRANT SELECT (workspace_id, connection_id, kind, tenant_id, released_at) ON instance_app_installations TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY "instance_app_routing" ON "instance_app_installations" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
