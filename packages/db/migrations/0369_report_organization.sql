CREATE TABLE "report_stars" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"actor" text NOT NULL,
	"report_id" uuid NOT NULL,
	CONSTRAINT "report_stars_workspace_id_actor_report_id_pk" PRIMARY KEY("workspace_id","actor","report_id")
);
--> statement-breakpoint
ALTER TABLE "report_stars" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "reports_workspace_id_idx" ON "reports" USING btree ("workspace_id","id");--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "via_agent" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reports" ADD COLUMN "tags" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "report_stars" ADD CONSTRAINT "report_stars_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_stars" ADD CONSTRAINT "report_stars_workspace_report_fk" FOREIGN KEY ("workspace_id","report_id") REFERENCES "public"."reports"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "report_stars" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "star_local_report" ON "report_stars" AS RESTRICTIVE FOR INSERT TO public WITH CHECK (exists (select 1 from public.reports r where r.workspace_id = report_stars.workspace_id and r.id = report_stars.report_id and r.deleted_at is null));
--> statement-breakpoint
ALTER TABLE public.report_stars FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, DELETE ON public.report_stars TO ocmgr_app;
