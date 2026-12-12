CREATE TABLE "act_journal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"run_key" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"call_key" text NOT NULL,
	"server_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"member_ids" uuid[] NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "act_journal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "act_journal" ADD CONSTRAINT "act_journal_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "act_journal" ADD CONSTRAINT "act_journal_workspace_id_server_id_gateway_servers_workspace_id_id_fk" FOREIGN KEY ("workspace_id","server_id") REFERENCES "public"."gateway_servers"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "act_journal_call_key_idx" ON "act_journal" USING btree ("workspace_id","call_key");--> statement-breakpoint
CREATE INDEX "act_journal_created_at_idx" ON "act_journal" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "act_journal_members_idx" ON "act_journal" USING gin ("member_ids");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "act_journal" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE act_journal FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON act_journal TO ocmgr_app;
GRANT SELECT (workspace_id, member_ids), UPDATE (result) ON act_journal TO ocmgr_redactor;
GRANT SELECT (id, created_at), DELETE ON act_journal TO ocmgr_sweeper;
CREATE POLICY act_journal_sweep_read ON act_journal FOR SELECT TO ocmgr_sweeper
  USING (created_at < now() - interval '30 days');
CREATE POLICY act_journal_sweep_delete ON act_journal FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '30 days');
