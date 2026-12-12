CREATE TABLE "organisation_members" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"first_seen" timestamp with time zone,
	"last_seen" timestamp with time zone,
	CONSTRAINT "organisation_members_workspace_id_organisation_id_member_id_pk" PRIMARY KEY("workspace_id","organisation_id","member_id")
);
--> statement-breakpoint
ALTER TABLE "organisation_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organisation_tags" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'system' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisation_tags_workspace_id_organisation_id_tag_id_pk" PRIMARY KEY("workspace_id","organisation_id","tag_id")
);
--> statement-breakpoint
ALTER TABLE "organisation_tags" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "organisations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"domain" text,
	"github_login" text,
	"employees" integer,
	"member_count" integer DEFAULT 0 NOT NULL,
	"new_members_12w" integer DEFAULT 0 NOT NULL,
	"prev_members_12w" integer DEFAULT 0 NOT NULL,
	"activity_90d" integer DEFAULT 0 NOT NULL,
	"source_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen" timestamp with time zone,
	"last_seen" timestamp with time zone,
	"rebuilt_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisations_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "organisations_kind" CHECK (kind in ('email_domain', 'github_org')),
	CONSTRAINT "organisations_employees_positive" CHECK (employees is null or employees > 0)
);
--> statement-breakpoint
ALTER TABLE "organisations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_events" ADD COLUMN "thread_ref" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "team_domains" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "reply_sla_hours" integer DEFAULT 4 NOT NULL;--> statement-breakpoint
ALTER TABLE "organisation_members" ADD CONSTRAINT "organisation_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_members" ADD CONSTRAINT "organisation_members_organisation_fk" FOREIGN KEY ("workspace_id","organisation_id") REFERENCES "public"."organisations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_members" ADD CONSTRAINT "organisation_members_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_tags" ADD CONSTRAINT "organisation_tags_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_tags" ADD CONSTRAINT "organisation_tags_organisation_fk" FOREIGN KEY ("workspace_id","organisation_id") REFERENCES "public"."organisations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_tags" ADD CONSTRAINT "organisation_tags_tag_fk" FOREIGN KEY ("workspace_id","tag_id") REFERENCES "public"."tags"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organisation_members_member_idx" ON "organisation_members" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE INDEX "organisation_tags_tag_idx" ON "organisation_tags" USING btree ("workspace_id","tag_id","organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organisations_workspace_key_key" ON "organisations" USING btree ("workspace_id","key");--> statement-breakpoint
CREATE INDEX "organisations_members_idx" ON "organisations" USING btree ("workspace_id","member_count" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "activity_events_occurred_idx" ON "activity_events" USING btree ("workspace_id","occurred_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "activity_events_thread_idx" ON "activity_events" USING btree ("workspace_id","thread_ref","occurred_at") WHERE thread_ref is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_members" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_tags" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);