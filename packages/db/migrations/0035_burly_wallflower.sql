-- Hand-added ahead of the generated statements below, because drizzle-kit
-- generates schema and not data, and the check constraint at the end of this
-- file validates the rows that are already there.
--
-- `plan_status` has existed since the Phase 0 schema with the default 'trial'
-- and no reader anywhere. Every row on every existing install therefore says
-- 'trial', which is not one of the five words ADR 0018 settled on and would
-- fail the constraint. Nothing has ever read the column, so rewriting it is not
-- losing an answer — it is replacing a claim nothing could substantiate with
-- the true one: this workspace has never spoken to Polar.
UPDATE "workspace_settings" SET "plan_status" = 'none' WHERE "plan_status" <> 'none';--> statement-breakpoint
CREATE TABLE "polar_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "polar_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_settings" ALTER COLUMN "plan_status" SET DEFAULT 'none';--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "plan_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "polar_customer_id" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "polar_subscription_id" text;--> statement-breakpoint
ALTER TABLE "polar_events" ADD CONSTRAINT "polar_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "polar_events_event_id_idx" ON "polar_events" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "polar_events_workspace_received_idx" ON "polar_events" USING btree ("workspace_id","received_at");--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_plan_status" CHECK ("workspace_settings"."plan_status" in ('none', 'trialing', 'active', 'past_due', 'canceled'));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "polar_events" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);