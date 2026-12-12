CREATE TABLE "migration_record_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	CONSTRAINT "migration_record_identities_key" UNIQUE("workspace_id","record_id","identity_id")
);
--> statement-breakpoint
ALTER TABLE "migration_record_identities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "migration_record_identities" ADD CONSTRAINT "migration_record_identities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_record_identities" ADD CONSTRAINT "migration_record_identities_workspace_id_record_id_migration_records_workspace_id_id_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."migration_records"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_record_identities" ADD CONSTRAINT "migration_record_identities_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "migration_record_identities_subject_idx" ON "migration_record_identities" USING btree ("workspace_id","identity_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "migration_record_identities" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE migration_record_identities FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON migration_record_identities TO ocmgr_app;
GRANT SELECT ON migration_record_identities TO ocmgr_redactor;
