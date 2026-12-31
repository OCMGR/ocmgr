CREATE TABLE "label_duplicates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"tag_id" uuid,
	"segment_id" uuid,
	"field_id" uuid,
	"label" jsonb NOT NULL,
	"origin_identity_id" uuid,
	"from_member_id" uuid NOT NULL,
	"merged_at" timestamp with time zone NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "label_duplicates_one_key" CHECK (num_nonnulls(tag_id, segment_id, field_id) = 1)
);
--> statement-breakpoint
ALTER TABLE "label_duplicates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "inbound_events" ADD COLUMN "outages" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "origin_identity_id" uuid;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "origin_member_id" uuid;--> statement-breakpoint
ALTER TABLE "member_custom_values" ADD COLUMN "origin_identity_id" uuid;--> statement-breakpoint
ALTER TABLE "member_custom_values" ADD COLUMN "origin_member_id" uuid;--> statement-breakpoint
ALTER TABLE "member_tags" ADD COLUMN "origin_identity_id" uuid;--> statement-breakpoint
ALTER TABLE "member_tags" ADD COLUMN "origin_member_id" uuid;--> statement-breakpoint
ALTER TABLE "segment_members" ADD COLUMN "origin_identity_id" uuid;--> statement-breakpoint
ALTER TABLE "segment_members" ADD COLUMN "origin_member_id" uuid;--> statement-breakpoint
ALTER TABLE "label_duplicates" ADD CONSTRAINT "label_duplicates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label_duplicates" ADD CONSTRAINT "label_duplicates_tag_fk" FOREIGN KEY ("workspace_id","member_id","tag_id") REFERENCES "public"."member_tags"("workspace_id","member_id","tag_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label_duplicates" ADD CONSTRAINT "label_duplicates_segment_fk" FOREIGN KEY ("workspace_id","segment_id","member_id") REFERENCES "public"."segment_members"("workspace_id","segment_id","member_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label_duplicates" ADD CONSTRAINT "label_duplicates_value_fk" FOREIGN KEY ("workspace_id","member_id","field_id") REFERENCES "public"."member_custom_values"("workspace_id","member_id","field_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "label_duplicates_member_idx" ON "label_duplicates" USING btree ("workspace_id","member_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "label_duplicates" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "label_duplicates" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "label_duplicates" TO ocmgr_app;--> statement-breakpoint
-- An erasure decides on these rows, as it does on the labels that they stand behind.
GRANT SELECT ON "label_duplicates" TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE ("origin_identity_id", "origin_member_id") ON "notes" TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE ("outages") ON "inbound_events" TO ocmgr_app;
