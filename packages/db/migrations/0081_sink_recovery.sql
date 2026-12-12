CREATE TABLE "sink_event_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"sink_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sink_event_receipts_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "sink_event_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sink_event_receipts" ADD CONSTRAINT "sink_event_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sink_event_receipts" ADD CONSTRAINT "sink_event_receipts_sink_fk" FOREIGN KEY ("workspace_id","sink_id") REFERENCES "public"."sinks"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sink_event_receipts_sink_event_key" ON "sink_event_receipts" USING btree ("sink_id","event_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sink_event_receipts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "sink_event_receipts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON "sink_event_receipts" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "sink_event_receipts" TO ocmgr_redactor;
--> statement-breakpoint
-- Discovery carries no filter, connection, credentials or delivery payload.
GRANT SELECT ("workspace_id", "id") ON "sinks" TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY "sink_recovery" ON "sinks" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
