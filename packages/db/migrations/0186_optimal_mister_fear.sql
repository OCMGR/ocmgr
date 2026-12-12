CREATE TABLE "organisation_set_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"set_id" uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"entered_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"left_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "organisation_set_memberships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organisation_sets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"filter" jsonb NOT NULL,
	"definition_version" integer DEFAULT 1 NOT NULL,
	"evaluated_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organisation_sets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_sets_workspace_id_id_idx" ON "organisation_sets" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "organisation_set_memberships" ADD CONSTRAINT "organisation_set_memberships_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_set_memberships" ADD CONSTRAINT "organisation_set_memberships_workspace_id_set_id_organisation_sets_workspace_id_id_fk" FOREIGN KEY ("workspace_id","set_id") REFERENCES "public"."organisation_sets"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_sets" ADD CONSTRAINT "organisation_sets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_set_memberships_open_idx" ON "organisation_set_memberships" USING btree ("workspace_id","set_id","organisation_id") WHERE "organisation_set_memberships"."left_at" is null;--> statement-breakpoint
CREATE INDEX "organisation_set_memberships_history_idx" ON "organisation_set_memberships" USING btree ("workspace_id","set_id","entered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_sets_name_idx" ON "organisation_sets" USING btree ("workspace_id",lower("name")) WHERE "organisation_sets"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "organisation_sets_due_idx" ON "organisation_sets" USING btree ("evaluated_at" NULLS FIRST,"id") WHERE "organisation_sets"."deleted_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_set_memberships" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_sets" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE organisation_sets FORCE ROW LEVEL SECURITY;
ALTER TABLE organisation_set_memberships FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON organisation_sets TO ocmgr_app;
GRANT SELECT, INSERT ON organisation_set_memberships TO ocmgr_app;
GRANT UPDATE (left_at) ON organisation_set_memberships TO ocmgr_app;
GRANT SELECT (id, workspace_id, evaluated_at, deleted_at) ON organisation_sets TO ocmgr_sweeper;
CREATE POLICY organisation_sets_sweep ON organisation_sets FOR SELECT TO ocmgr_sweeper USING (true);
