CREATE TYPE "public"."inbound_status" AS ENUM('received', 'processed', 'failed', 'ignored');--> statement-breakpoint
CREATE TABLE "inbound_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider_event_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload" jsonb,
	"raw_payload" "bytea",
	"content_type" text DEFAULT 'application/json' NOT NULL,
	"adapter" text DEFAULT 'connector' NOT NULL,
	"verified" boolean NOT NULL,
	"status" "inbound_status" DEFAULT 'received' NOT NULL,
	"processed_at" timestamp with time zone,
	"dispatched_at" timestamp with time zone,
	"error" text,
	"ingest_run_id" uuid,
	"replayed_from" uuid,
	"effects" jsonb,
	CONSTRAINT "inbound_events_tenant_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "inbound_events_delivery_key" UNIQUE("workspace_id","connection_id","provider_event_id"),
	CONSTRAINT "inbound_events_delivery_length" CHECK (length(provider_event_id) between 1 and 640)
);
--> statement-breakpoint
ALTER TABLE "inbound_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_connection_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_run_fk" FOREIGN KEY ("workspace_id","ingest_run_id") REFERENCES "public"."ingest_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD CONSTRAINT "inbound_events_replay_fk" FOREIGN KEY ("workspace_id","replayed_from") REFERENCES "public"."inbound_events"("workspace_id","id") ON DELETE set null ("replayed_from") ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inbound_events_log_idx" ON "inbound_events" USING btree ("workspace_id","received_at","id");--> statement-breakpoint
CREATE INDEX "inbound_events_recovery_idx" ON "inbound_events" USING btree ("received_at") WHERE dispatched_at is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "inbound_events" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE inbound_events FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON inbound_events TO ocmgr_app;
GRANT UPDATE (status, processed_at, dispatched_at, error, ingest_run_id, effects) ON inbound_events TO ocmgr_app;
GRANT SELECT (id, workspace_id, received_at, status, dispatched_at) ON inbound_events TO ocmgr_sweeper;
GRANT DELETE ON inbound_events TO ocmgr_sweeper;
CREATE POLICY inbound_recovery ON inbound_events FOR SELECT TO ocmgr_sweeper USING (true);
CREATE POLICY inbound_retention ON inbound_events FOR DELETE TO ocmgr_sweeper USING (received_at < now() - interval '30 days');
-- ANDed with every permissive policy, even if a caller has set a tenant GUC.
CREATE POLICY inbound_retention_bound ON inbound_events AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (received_at < now() - interval '30 days');
