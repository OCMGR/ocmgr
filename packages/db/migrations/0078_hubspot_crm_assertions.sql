CREATE TABLE "crm_assertions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid,
	"object_type" text NOT NULL,
	"external_id" text NOT NULL,
	"digest" text NOT NULL,
	"data" jsonb,
	"source_updated_at" timestamp with time zone,
	"fetched_at" timestamp with time zone NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "crm_assertions_digest_key" UNIQUE("workspace_id","connection_id","object_type","external_id","digest")
);
--> statement-breakpoint
ALTER TABLE "crm_assertions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "crm_assertions" ADD CONSTRAINT "crm_assertions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_assertions" ADD CONSTRAINT "crm_assertions_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_assertions" ADD CONSTRAINT "crm_assertions_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_assertions_latest_idx" ON "crm_assertions" USING btree ("workspace_id","connection_id","object_type","external_id","fetched_at");--> statement-breakpoint
CREATE INDEX "crm_assertions_identity_idx" ON "crm_assertions" USING btree ("workspace_id","identity_id");--> statement-breakpoint
ALTER TABLE crm_assertions FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT ON crm_assertions TO ocmgr_app;
GRANT SELECT ON crm_assertions TO ocmgr_redactor;
GRANT UPDATE(data,redacted_at) ON crm_assertions TO ocmgr_redactor;
CREATE FUNCTION crm_assertions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CRM assertions are append-only'; END IF;
 IF NEW.data IS NOT NULL OR NEW.redacted_at IS NULL OR current_user<>'ocmgr_redactor'
 THEN RAISE EXCEPTION 'Only erasure may clear CRM assertions'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER crm_assertions_guard BEFORE UPDATE OR DELETE ON crm_assertions
 FOR EACH ROW EXECUTE FUNCTION crm_assertions_guard();
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "crm_assertions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);