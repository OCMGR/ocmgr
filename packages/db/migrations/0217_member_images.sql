CREATE TABLE "entity_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"identity_id" uuid,
	"organisation_key" text,
	"source_digest" text NOT NULL,
	"source_version" text NOT NULL,
	"content_digest" text,
	"image" "bytea",
	"width" integer DEFAULT 96 NOT NULL,
	"height" integer DEFAULT 96 NOT NULL,
	"kind" text NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "entity_images_subject" CHECK ((identity_id is not null and organisation_key is null and kind = 'photo' and image is not null) or (identity_id is null and organisation_key is not null and kind = 'logo')),
	CONSTRAINT "entity_images_size" CHECK (width = 96 and height = 96 and octet_length(image) <= 32768),
	CONSTRAINT "entity_images_digest" CHECK ((image is null) = (content_digest is null))
);
--> statement-breakpoint
ALTER TABLE "entity_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "entity_images" ADD CONSTRAINT "entity_images_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entity_images" ADD CONSTRAINT "entity_images_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entity_images_source_idx" ON "entity_images" USING btree ("workspace_id","source_digest");--> statement-breakpoint
CREATE UNIQUE INDEX "entity_images_identity_key" ON "entity_images" USING btree ("workspace_id","identity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "entity_images_organisation_key" ON "entity_images" USING btree ("workspace_id","organisation_key");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "entity_images" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE entity_images FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON entity_images TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, DELETE ON entity_images TO ocmgr_redactor;
