CREATE TABLE "crm_confirmations" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"object_type" text NOT NULL,
	"external_id" text NOT NULL,
	"digest" text NOT NULL,
	"confirmed_at" text NOT NULL,
	CONSTRAINT "crm_confirmations_workspace_id_connection_id_object_type_external_id_pk" PRIMARY KEY("workspace_id","connection_id","object_type","external_id")
);
--> statement-breakpoint
ALTER TABLE "crm_confirmations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "crm_confirmations" ADD CONSTRAINT "crm_confirmations_assertion_fk" FOREIGN KEY ("workspace_id","connection_id","object_type","external_id","digest") REFERENCES "public"."crm_assertions"("workspace_id","connection_id","object_type","external_id","digest") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "crm_confirmations" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE crm_confirmations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON crm_confirmations TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (digest, confirmed_at) ON crm_confirmations TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, DELETE ON crm_confirmations TO ocmgr_redactor;
