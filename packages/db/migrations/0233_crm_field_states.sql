CREATE TABLE "crm_field_states" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"field" "observation_field" NOT NULL,
	"state" text NOT NULL,
	"cleared_at" timestamp with time zone NOT NULL,
	"source_updated_at" timestamp with time zone,
	"property_updated_at" timestamp with time zone,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "crm_field_states_workspace_id_identity_id_field_pk" PRIMARY KEY("workspace_id","identity_id","field"),
	CONSTRAINT "crm_field_states_state_check" CHECK ("crm_field_states"."state" in ('VALUE', 'CLEARED'))
);
--> statement-breakpoint
ALTER TABLE "crm_field_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "crm_field_states" ADD CONSTRAINT "crm_field_states_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_field_states" ADD CONSTRAINT "crm_field_states_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_field_states" ADD CONSTRAINT "crm_field_states_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crm_field_states_connection_idx" ON "crm_field_states" USING btree ("workspace_id","connection_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "crm_field_states" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE crm_field_states FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON crm_field_states TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (state, cleared_at, source_updated_at, property_updated_at, fetched_at) ON crm_field_states TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON crm_field_states TO ocmgr_redactor;
