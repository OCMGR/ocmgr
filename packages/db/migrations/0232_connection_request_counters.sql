CREATE TABLE "connection_request_counters" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"period" text NOT NULL,
	"attempts" integer NOT NULL,
	CONSTRAINT "connection_request_counters_workspace_id_connection_id_pk" PRIMARY KEY("workspace_id","connection_id")
);
--> statement-breakpoint
ALTER TABLE "connection_request_counters" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "connection_request_counters" ADD CONSTRAINT "connection_request_counters_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_request_counters" ADD CONSTRAINT "connection_request_counters_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "connection_request_counters" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE connection_request_counters FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON connection_request_counters TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (period, attempts) ON connection_request_counters TO ocmgr_app;
