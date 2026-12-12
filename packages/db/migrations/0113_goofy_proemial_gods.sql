CREATE TABLE "organisation_custom_values" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"field_id" uuid NOT NULL,
	"value" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisation_custom_values_workspace_id_organisation_id_field_id_pk" PRIMARY KEY("workspace_id","organisation_id","field_id")
);
--> statement-breakpoint
ALTER TABLE "organisation_custom_values" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "custom_fields" ADD COLUMN "subject" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "organisation_custom_values" ADD CONSTRAINT "organisation_custom_values_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_custom_values" ADD CONSTRAINT "organisation_custom_values_organisation_fk" FOREIGN KEY ("workspace_id","organisation_id") REFERENCES "public"."organisations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_custom_values" ADD CONSTRAINT "organisation_custom_values_field_fk" FOREIGN KEY ("workspace_id","field_id") REFERENCES "public"."custom_fields"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organisation_custom_values_field_idx" ON "organisation_custom_values" USING btree ("workspace_id","field_id","organisation_id");--> statement-breakpoint
ALTER TABLE "custom_fields" ADD CONSTRAINT "custom_fields_subject" CHECK (subject in ('member', 'organisation', 'both'));--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_custom_values" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE organisation_custom_values FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON organisation_custom_values TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, UPDATE(subject) ON custom_fields TO ocmgr_app;
