CREATE TABLE "outbox_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"tenant" text NOT NULL,
	"destination_id" text NOT NULL,
	"event_key" text NOT NULL,
	"original_id" uuid,
	"transport_id" text NOT NULL,
	"topic" text,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"attempt_id" text,
	"attempts" integer,
	"code" text,
	"manual" boolean DEFAULT false NOT NULL,
	"state" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "outbox_scans" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"tenant" text NOT NULL,
	"through" timestamp with time zone,
	"until" timestamp with time zone,
	"cursor" text,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "outbox_scans_workspace_id_tenant_pk" PRIMARY KEY("workspace_id","tenant")
);
--> statement-breakpoint
ALTER TABLE "outbox_scans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbox_deliveries" ADD CONSTRAINT "outbox_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_scans" ADD CONSTRAINT "outbox_scans_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_delivery_identity" ON "outbox_deliveries" USING btree ("workspace_id","tenant","destination_id","event_key");--> statement-breakpoint
CREATE INDEX "outbox_recent" ON "outbox_deliveries" USING btree ("workspace_id","first_at","id");--> statement-breakpoint
CREATE INDEX "outbox_target" ON "outbox_deliveries" USING btree ("workspace_id","destination_id","first_at","id");--> statement-breakpoint
CREATE INDEX "outbox_event" ON "outbox_deliveries" USING btree ("workspace_id","original_id");--> statement-breakpoint
CREATE INDEX "outbox_topic" ON "outbox_deliveries" USING btree ("workspace_id","topic","first_at","id");--> statement-breakpoint
CREATE INDEX "outbox_attention" ON "outbox_deliveries" USING btree ("workspace_id","first_at","id") WHERE state in ('failed','rejected');--> statement-breakpoint
CREATE INDEX "outbox_expiry" ON "outbox_deliveries" USING btree ("first_at");--> statement-breakpoint
CREATE INDEX "outbox_scan_expiry" ON "outbox_scans" USING btree ("checked_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbox_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbox_scans" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE outbox_deliveries FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON outbox_deliveries TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT (id, first_at), DELETE ON outbox_deliveries TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY outbox_deliveries_expired ON outbox_deliveries AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (first_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY outbox_deliveries_prune ON outbox_deliveries AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (first_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY outbox_deliveries_bound ON outbox_deliveries AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (first_at < now() - interval '14 days');
--> statement-breakpoint
ALTER TABLE outbox_scans FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON outbox_scans TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT (workspace_id, tenant, checked_at), DELETE ON outbox_scans TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY outbox_scans_expired ON outbox_scans AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (checked_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY outbox_scans_prune ON outbox_scans AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (checked_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY outbox_scans_bound ON outbox_scans AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (checked_at < now() - interval '14 days');
