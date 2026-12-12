CREATE UNIQUE INDEX "mcp_subscriptions_workspace_id_id_idx" ON "mcp_subscriptions" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE TABLE "mcp_subscription_members" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"subscription_id" text NOT NULL,
	"member_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "mcp_subscription_members_workspace_id_subscription_id_member_id_pk" PRIMARY KEY("workspace_id","subscription_id","member_id")
);
--> statement-breakpoint
ALTER TABLE "mcp_subscription_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_subscription_members" ADD CONSTRAINT "mcp_subscription_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_subscription_members" ADD CONSTRAINT "mcp_subscription_members_workspace_id_subscription_id_mcp_subscriptions_workspace_id_id_fk" FOREIGN KEY ("workspace_id","subscription_id") REFERENCES "public"."mcp_subscriptions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_subscription_members" ADD CONSTRAINT "mcp_subscription_members_workspace_id_member_id_members_workspace_id_id_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_subscription_members_erasure_idx" ON "mcp_subscription_members" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_subscription_members" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE mcp_subscription_members FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON mcp_subscription_members TO ocmgr_app;
GRANT SELECT, DELETE ON mcp_subscription_members TO ocmgr_redactor;
