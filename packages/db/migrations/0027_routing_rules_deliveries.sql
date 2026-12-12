-- Hand-reordered: the `activity_events` unique constraint is moved ahead of
-- `deliveries_activity_fk`, which references it. drizzle-kit emits new tables,
-- then their foreign keys, then altered tables, so the generated order declared
-- the key before the thing it points at and the migration failed with 42830.
ALTER TABLE "activity_events" ADD CONSTRAINT "activity_events_workspace_id_id_key" UNIQUE("workspace_id","id");--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"activity_id" uuid NOT NULL,
	"status" "delivery_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"channel_id" text NOT NULL,
	"slack_ts" text,
	"error" text,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deliveries_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "routing_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"name" text NOT NULL,
	"source_kind" "source_kind" NOT NULL,
	"event_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"destination_connection_id" uuid NOT NULL,
	"destination_channel_id" text NOT NULL,
	"destination_channel_name" text,
	"template" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'user' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "routing_rules_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "routing_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_rule_fk" FOREIGN KEY ("workspace_id","rule_id") REFERENCES "public"."routing_rules"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_activity_fk" FOREIGN KEY ("workspace_id","activity_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_destination_fk" FOREIGN KEY ("workspace_id","destination_connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_rule_activity_key" ON "deliveries" USING btree ("rule_id","activity_id");--> statement-breakpoint
CREATE INDEX "deliveries_activity_idx" ON "deliveries" USING btree ("workspace_id","activity_id");--> statement-breakpoint
CREATE INDEX "deliveries_rule_created_idx" ON "deliveries" USING btree ("workspace_id","rule_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "routing_rules_live_idx" ON "routing_rules" USING btree ("workspace_id","source_kind") WHERE enabled and deleted_at is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "routing_rules" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);