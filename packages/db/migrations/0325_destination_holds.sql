CREATE TABLE "destination_held_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"hold_id" uuid NOT NULL,
	"destination_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"topic" text NOT NULL,
	"original_id" text NOT NULL,
	"state" text DEFAULT 'held' NOT NULL,
	"first_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "destination_held_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "destination_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"destination_id" text NOT NULL,
	"disabled_at" timestamp with time zone NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"topics" text[] NOT NULL,
	"enabled_at" timestamp with time zone,
	"choice" text,
	"selected_count" integer,
	"next_scan_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "destination_holds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "destination_holds_workspace_id_idx" ON "destination_holds" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "destination_held_deliveries" ADD CONSTRAINT "destination_held_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destination_held_deliveries" ADD CONSTRAINT "destination_held_deliveries_workspace_id_hold_id_destination_holds_workspace_id_id_fk" FOREIGN KEY ("workspace_id","hold_id") REFERENCES "public"."destination_holds"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "destination_holds" ADD CONSTRAINT "destination_holds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "destination_held_deliveries_event_idx" ON "destination_held_deliveries" USING btree ("workspace_id","hold_id","event_id","topic");--> statement-breakpoint
CREATE INDEX "destination_held_deliveries_pending_idx" ON "destination_held_deliveries" USING btree ("workspace_id","hold_id","state","created_at","id");--> statement-breakpoint
CREATE INDEX "destination_held_deliveries_history_idx" ON "destination_held_deliveries" USING btree ("workspace_id","destination_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "destination_holds_episode_idx" ON "destination_holds" USING btree ("workspace_id","destination_id","disabled_at");--> statement-breakpoint
CREATE INDEX "destination_holds_due_idx" ON "destination_holds" USING btree ("next_scan_at","workspace_id","id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "destination_held_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "destination_holds" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE destination_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE destination_held_deliveries FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON destination_holds, destination_held_deliveries TO ocmgr_app;
-- Discovery only; all window, event and receipt work runs inside db.tenant().
GRANT SELECT (workspace_id, id, next_scan_at) ON destination_holds TO ocmgr_sweeper;
CREATE POLICY destination_holds_sweep ON destination_holds FOR SELECT TO ocmgr_sweeper USING (true);
