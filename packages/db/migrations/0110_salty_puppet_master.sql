CREATE TABLE "organisation_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"canonical_key" text NOT NULL,
	"alias_key" text NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'system' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "organisation_aliases_not_self" CHECK (canonical_key <> alias_key)
);
--> statement-breakpoint
ALTER TABLE "organisation_aliases" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organisation_aliases" ADD CONSTRAINT "organisation_aliases_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_aliases_live_key" ON "organisation_aliases" USING btree ("workspace_id","alias_key") WHERE removed_at is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_aliases" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE organisation_aliases FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON organisation_aliases TO ocmgr_app;
