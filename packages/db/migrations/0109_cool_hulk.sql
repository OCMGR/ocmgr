CREATE TABLE "activity_tags" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"activity_event_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'system' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "activity_tags_activity_event_id_tag_id_pk" PRIMARY KEY("activity_event_id","tag_id")
);
--> statement-breakpoint
ALTER TABLE "activity_tags" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_tags" ADD CONSTRAINT "activity_tags_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_tags" ADD CONSTRAINT "activity_tags_workspace_id_activity_event_id_activity_events_workspace_id_id_fk" FOREIGN KEY ("workspace_id","activity_event_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_tags" ADD CONSTRAINT "activity_tags_workspace_id_tag_id_tags_workspace_id_id_fk" FOREIGN KEY ("workspace_id","tag_id") REFERENCES "public"."tags"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "activity_tags" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "activity_tags" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "activity_tags" TO ocmgr_app;

--> statement-breakpoint
GRANT SELECT, UPDATE (removed_at) ON "activity_tags" TO ocmgr_redactor;
