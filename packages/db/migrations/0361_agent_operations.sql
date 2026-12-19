CREATE TABLE "attention_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"item_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"comment" text,
	"key" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attention_activity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "attention_followers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"item_id" uuid NOT NULL,
	"recipient" text NOT NULL,
	"following" boolean DEFAULT false NOT NULL,
	"muted_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "attention_followers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "attention_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"source_key" text NOT NULL,
	"service" text NOT NULL,
	"reason" text NOT NULL,
	"assignee" text,
	"state" text DEFAULT 'open' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"episode" integer DEFAULT 1 NOT NULL,
	"impact" integer DEFAULT 1 NOT NULL,
	"due_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attention_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "attention_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"item_id" uuid,
	"recipient" text NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attention_notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "attention_preferences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recipient" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "attention_preferences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "community_action_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"action_id" uuid NOT NULL,
	"source" text NOT NULL,
	"evidence_key" text NOT NULL,
	"state" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "community_action_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "community_action_subjects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"action_id" uuid NOT NULL,
	"member_id" uuid,
	"organisation_id" uuid,
	"role" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "community_action_subjects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "community_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"run_id" uuid,
	"operation_key" text NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"evidence" text NOT NULL,
	"parent_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "community_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "gateway_policy_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"server_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"revision" integer NOT NULL,
	"digest" text NOT NULL,
	"proposal" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "gateway_policy_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "issue_occurrences" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"item_id" uuid NOT NULL,
	"episode" integer NOT NULL,
	"operation" text NOT NULL,
	"delivery_id" text,
	"dispatch_id" uuid,
	"run_id" uuid,
	"state" text DEFAULT 'open' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_occurrences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "workflow_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"subscription_id" text NOT NULL,
	"revision" integer NOT NULL,
	"enabled" boolean NOT NULL,
	"plan" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_definitions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "workflow_dispatches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"definition_id" uuid NOT NULL,
	"tenant" text NOT NULL,
	"destination_id" text NOT NULL,
	"event_key" text NOT NULL,
	"transport_id" text NOT NULL,
	"latest_run" uuid,
	"state" text DEFAULT 'no_update' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_dispatches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"principal" text NOT NULL,
	"client_id" text DEFAULT '' NOT NULL,
	"dispatch_id" uuid NOT NULL,
	"execution_key" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"sequence" integer DEFAULT 0 NOT NULL,
	"external_id" text,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "workflow_steps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"run_id" uuid NOT NULL,
	"source" text NOT NULL,
	"update_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"digest" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_steps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD COLUMN "policy_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "attention_activity" ADD CONSTRAINT "attention_activity_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attention_followers" ADD CONSTRAINT "attention_followers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attention_items" ADD CONSTRAINT "attention_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attention_notifications" ADD CONSTRAINT "attention_notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attention_preferences" ADD CONSTRAINT "attention_preferences_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_action_evidence" ADD CONSTRAINT "community_action_evidence_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_action_subjects" ADD CONSTRAINT "community_action_subjects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_actions" ADD CONSTRAINT "community_actions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_policy_requests" ADD CONSTRAINT "gateway_policy_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_occurrences" ADD CONSTRAINT "issue_occurrences_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_definitions" ADD CONSTRAINT "workflow_definitions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_dispatches" ADD CONSTRAINT "workflow_dispatches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attention_activity_key" ON "attention_activity" USING btree ("workspace_id","item_id","key");--> statement-breakpoint
CREATE INDEX "attention_history" ON "attention_activity" USING btree ("workspace_id","item_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attention_follower" ON "attention_followers" USING btree ("workspace_id","item_id","recipient");--> statement-breakpoint
CREATE UNIQUE INDEX "attention_identity" ON "attention_items" USING btree ("workspace_id","principal","client_id","source","source_key");--> statement-breakpoint
CREATE INDEX "active_attention" ON "attention_items" USING btree ("workspace_id","updated_at","id") WHERE closed_at is null;--> statement-breakpoint
CREATE INDEX "my_attention" ON "attention_items" USING btree ("workspace_id","assignee","updated_at","id") WHERE closed_at is null;--> statement-breakpoint
CREATE INDEX "closed_attention" ON "attention_items" USING btree ("workspace_id","closed_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_once" ON "attention_notifications" USING btree ("workspace_id","recipient","key");--> statement-breakpoint
CREATE INDEX "notification_due" ON "attention_notifications" USING btree ("workspace_id","state","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attention_recipient" ON "attention_preferences" USING btree ("workspace_id","recipient");--> statement-breakpoint
CREATE UNIQUE INDEX "action_evidence_key" ON "community_action_evidence" USING btree ("workspace_id","action_id","source","evidence_key");--> statement-breakpoint
CREATE UNIQUE INDEX "action_subject" ON "community_action_subjects" USING btree ("workspace_id","action_id","member_id","role");--> statement-breakpoint
CREATE INDEX "subject_timeline" ON "community_action_subjects" USING btree ("workspace_id","member_id","occurred_at","action_id");--> statement-breakpoint
CREATE INDEX "organisation_timeline" ON "community_action_subjects" USING btree ("workspace_id","organisation_id","occurred_at","action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "action_operation" ON "community_actions" USING btree ("workspace_id","principal","client_id","operation_key");--> statement-breakpoint
CREATE INDEX "action_timeline" ON "community_actions" USING btree ("workspace_id","occurred_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_gateway_request" ON "gateway_policy_requests" USING btree ("workspace_id","server_id","principal","client_id","digest","generation","revision") WHERE state='pending';--> statement-breakpoint
CREATE INDEX "gateway_request_expiry" ON "gateway_policy_requests" USING btree ("workspace_id","state","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_operation" ON "issue_occurrences" USING btree ("workspace_id","item_id","operation");--> statement-breakpoint
CREATE INDEX "issue_dispatch" ON "issue_occurrences" USING btree ("workspace_id","dispatch_id","state");--> statement-breakpoint
CREATE INDEX "issue_delivery" ON "issue_occurrences" USING btree ("workspace_id","delivery_id","state");--> statement-breakpoint
CREATE INDEX "issue_impact" ON "issue_occurrences" USING btree ("workspace_id","item_id","episode","state");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_revision" ON "workflow_definitions" USING btree ("workspace_id","subscription_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_delivery" ON "workflow_dispatches" USING btree ("workspace_id","tenant","destination_id","event_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_transport" ON "workflow_dispatches" USING btree ("workspace_id","transport_id","destination_id");--> statement-breakpoint
CREATE INDEX "workflow_states" ON "workflow_dispatches" USING btree ("workspace_id","state","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_execution" ON "workflow_runs" USING btree ("workspace_id","dispatch_id","execution_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_update" ON "workflow_steps" USING btree ("workspace_id","run_id","source","update_id");--> statement-breakpoint
CREATE INDEX "workflow_history" ON "workflow_steps" USING btree ("workspace_id","run_id","sequence");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_activity" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_followers" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_items" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_notifications" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "attention_preferences" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "community_action_evidence" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "community_action_subjects" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "community_actions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "gateway_policy_requests" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "issue_occurrences" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workflow_definitions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workflow_dispatches" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workflow_runs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workflow_steps" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE attention_activity FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attention_activity TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE attention_followers FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attention_followers TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE attention_items FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attention_items TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE attention_notifications FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attention_notifications TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE attention_preferences FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON attention_preferences TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE community_action_evidence FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON community_action_evidence TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE community_action_subjects FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON community_action_subjects TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE community_actions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON community_actions TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE gateway_policy_requests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON gateway_policy_requests TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE issue_occurrences FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON issue_occurrences TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE workflow_definitions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON workflow_definitions TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE workflow_dispatches FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON workflow_dispatches TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE workflow_runs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON workflow_runs TO ocmgr_app;
--> statement-breakpoint
ALTER TABLE workflow_steps FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON workflow_steps TO ocmgr_app;
--> statement-breakpoint
GRANT UPDATE(policy_revision) ON gateway_servers TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT (member_id,created_at,workspace_id), UPDATE (member_id) ON community_action_subjects TO ocmgr_redactor;
