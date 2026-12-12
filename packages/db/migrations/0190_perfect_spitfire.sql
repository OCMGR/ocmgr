CREATE TABLE "tool_idempotency" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"tool" text NOT NULL,
	"principal" text NOT NULL,
	"key_hash" text NOT NULL,
	"input_hash" text NOT NULL,
	"result" jsonb,
	"completed_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"expires_at" timestamp with time zone DEFAULT clock_timestamp() + interval '30 days' NOT NULL,
	CONSTRAINT "tool_idempotency_workspace_id_tool_principal_key_hash_pk" PRIMARY KEY("workspace_id","tool","principal","key_hash")
);
--> statement-breakpoint
ALTER TABLE "tool_idempotency" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tool_idempotency" ADD CONSTRAINT "tool_idempotency_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tool_idempotency_expiry_idx" ON "tool_idempotency" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tool_idempotency" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE tool_idempotency FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON tool_idempotency TO ocmgr_app;
GRANT SELECT (workspace_id, tool, principal, key_hash, expires_at), DELETE ON tool_idempotency TO ocmgr_sweeper;
CREATE POLICY tool_idempotency_sweep_read ON tool_idempotency FOR SELECT TO ocmgr_sweeper USING (expires_at < now());
CREATE POLICY tool_idempotency_sweep_delete ON tool_idempotency FOR DELETE TO ocmgr_sweeper USING (expires_at < now());
GRANT SELECT (workspace_id, tool), UPDATE (result, completed_at) ON tool_idempotency TO ocmgr_redactor;
