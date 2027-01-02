CREATE TABLE "workspace_logos" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"source" text NOT NULL,
	"image" "bytea",
	"content_digest" text,
	"connection_id" uuid,
	"connector" text,
	"source_version" text,
	"next_check_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "workspace_logos_workspace_id_source_pk" PRIMARY KEY("workspace_id","source"),
	CONSTRAINT "workspace_logos_source" CHECK ((source = 'upload' and image is not null and connection_id is null and connector is null and source_version is null and next_check_at is null) or (source = 'connection' and source_version is not null and next_check_at is not null and (image is null) = (connection_id is null) and (image is null) = (connector is null))),
	CONSTRAINT "workspace_logos_bytes" CHECK (octet_length(image) <= 65536),
	CONSTRAINT "workspace_logos_digest" CHECK ((image is null) = (content_digest is null))
);
--> statement-breakpoint
ALTER TABLE "workspace_logos" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_logos" ADD CONSTRAINT "workspace_logos_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "workspace_logos" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE workspace_logos FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON workspace_logos TO ocmgr_app;
