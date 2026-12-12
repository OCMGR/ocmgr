CREATE TABLE "routine_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"destination_id" text NOT NULL,
	"event_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"test" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"session_url" text,
	"error_code" text
);
--> statement-breakpoint
ALTER TABLE "routine_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "routine_destinations" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"url" text NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"topics" text[] NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"token_enc" "bytea" NOT NULL,
	"disabled_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "routine_destinations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "routine_event_receipts" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"destination_id" text NOT NULL,
	"event_id" text NOT NULL,
	CONSTRAINT "routine_event_receipts_destination_id_event_id_pk" PRIMARY KEY("destination_id","event_id")
);
--> statement-breakpoint
ALTER TABLE "routine_event_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_destinations_workspace_id_id_idx" ON "routine_destinations" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD CONSTRAINT "routine_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD CONSTRAINT "routine_deliveries_workspace_id_destination_id_routine_destinations_workspace_id_id_fk" FOREIGN KEY ("workspace_id","destination_id") REFERENCES "public"."routine_destinations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD CONSTRAINT "routine_destinations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_receipts" ADD CONSTRAINT "routine_event_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_event_receipts" ADD CONSTRAINT "routine_event_receipts_workspace_id_destination_id_routine_destinations_workspace_id_id_fk" FOREIGN KEY ("workspace_id","destination_id") REFERENCES "public"."routine_destinations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_deliveries_destination_event_idx" ON "routine_deliveries" USING btree ("destination_id","event_id");--> statement-breakpoint
CREATE INDEX "routine_deliveries_pending_idx" ON "routine_deliveries" USING btree ("workspace_id","next_attempt_at") WHERE "routine_deliveries"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "routine_deliveries_retention_idx" ON "routine_deliveries" USING btree ("finished_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "routine_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "routine_destinations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "routine_event_receipts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE routine_destinations FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE routine_event_receipts FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON routine_destinations, routine_deliveries TO ocmgr_app;
GRANT SELECT, INSERT ON routine_event_receipts TO ocmgr_app;
GRANT SELECT (id, workspace_id) ON routine_destinations TO ocmgr_sweeper;
CREATE POLICY routine_discovery ON routine_destinations FOR SELECT TO ocmgr_sweeper USING (true);
GRANT SELECT (id, finished_at), DELETE ON routine_deliveries TO ocmgr_sweeper;
CREATE POLICY routine_retention ON routine_deliveries TO ocmgr_sweeper
 USING (finished_at < now() - interval '30 days');
