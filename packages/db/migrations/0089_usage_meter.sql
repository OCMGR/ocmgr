CREATE TABLE "destination_usage_receipts" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"destination_id" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	CONSTRAINT "destination_usage_receipts_workspace_id_event_id_destination_id_pk" PRIMARY KEY("workspace_id","event_id","destination_id")
);
--> statement-breakpoint
ALTER TABLE "destination_usage_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "usage_days" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"count" bigint NOT NULL,
	"billed_at" timestamp with time zone,
	"submitted_count" bigint,
	"rolled_up_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_days_workspace_id_day_metric_pk" PRIMARY KEY("workspace_id","day","metric"),
	CONSTRAINT "usage_days_count" CHECK (count >= 0 and (submitted_count is null or submitted_count >= 0)),
	CONSTRAINT "usage_days_metric" CHECK (metric in ('events_in','events_out','events_in_backfill','events_out_backfill'))
);
--> statement-breakpoint
ALTER TABLE "usage_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "usage_backfill" boolean;--> statement-breakpoint
ALTER TABLE "ingest_runs" ADD COLUMN "completed_ingest" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "plan_tier" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "plan_included_events" integer;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "usage_cap_events" integer;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "usage_alert_fraction" double precision DEFAULT 0.8 NOT NULL;--> statement-breakpoint
ALTER TABLE "destination_usage_receipts" ADD CONSTRAINT "destination_usage_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destination_usage_receipts" ADD CONSTRAINT "destination_usage_receipts_workspace_id_event_id_outbound_events_workspace_id_id_fk" FOREIGN KEY ("workspace_id","event_id") REFERENCES "public"."outbound_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_days" ADD CONSTRAINT "usage_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "destination_usage_receipts_usage_idx" ON "destination_usage_receipts" USING btree ("workspace_id","sent_at");--> statement-breakpoint
CREATE INDEX "sink_deliveries_usage_idx" ON "sink_deliveries" USING btree ("workspace_id","sent_at");--> statement-breakpoint
CREATE INDEX "activity_events_usage_idx" ON "activity_events" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "deliveries_usage_idx" ON "deliveries" USING btree ("workspace_id","posted_at");--> statement-breakpoint
CREATE INDEX "observations_usage_idx" ON "observations" USING btree ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_usage" CHECK (plan_tier in ('none','starter','pro') and (plan_included_events is null or plan_included_events >= 0) and (usage_cap_events is null or usage_cap_events >= 0) and usage_alert_fraction > 0 and usage_alert_fraction <= 1);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "destination_usage_receipts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "usage_days" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE usage_days FORCE ROW LEVEL SECURITY;
ALTER TABLE destination_usage_receipts FORCE ROW LEVEL SECURITY;
GRANT SELECT ON usage_days, destination_usage_receipts TO ocmgr_app, ocmgr_redactor;
-- These are the customer's own limits: lowering them can only save money.
-- The plan columns deliberately remain outside both INSERT and UPDATE grants.
GRANT UPDATE (usage_cap_events, usage_alert_fraction) ON workspace_settings TO ocmgr_app;
-- Recover only completion evidence retained by older queued ingests. Unknown
-- history stays free; a null connection cursor alone does not prove completion.
UPDATE ingest_runs SET completed_ingest = true
WHERE status = 'succeeded' AND page_checkpoint->'nextCursor' = 'null'::jsonb;
