CREATE TABLE "organisation_exclusions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"key" text NOT NULL,
	"reason" text,
	"excluded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"excluded_by_type" "actor_type" NOT NULL,
	"excluded_by_id" text,
	"ended_at" timestamp with time zone,
	"ended_by_type" "actor_type",
	"ended_by_id" text,
	CONSTRAINT "organisation_exclusions_key" CHECK (key ~ '^(domain|github):[^[:space:]:]+$'),
	CONSTRAINT "organisation_exclusions_reason" CHECK (length(reason) <= 500)
);
--> statement-breakpoint
ALTER TABLE "organisation_exclusions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organisation_exclusions" ADD CONSTRAINT "organisation_exclusions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organisation_exclusions_key_history" ON "organisation_exclusions" USING btree ("workspace_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_exclusions_live_key" ON "organisation_exclusions" USING btree ("workspace_id","key") WHERE ended_at is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organisation_exclusions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE organisation_exclusions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON organisation_exclusions TO ocmgr_app;
--> statement-breakpoint
GRANT UPDATE (ended_at, ended_by_type, ended_by_id) ON organisation_exclusions TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT (workspace_id, key, ended_at) ON organisation_exclusions TO ocmgr_analytics;
--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;
--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.organisations WITH (security_barrier=true) AS
SELECT id AS organisation_id, name, kind, employees, first_seen, last_seen
FROM public.organisations o
WHERE NOT EXISTS (
  SELECT 1 FROM public.organisation_exclusions ex
  WHERE ex.workspace_id = o.workspace_id AND ex.key = o.key AND ex.ended_at IS NULL
);
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
