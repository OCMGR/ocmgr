CREATE TABLE "member_activity_ranks" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"n" integer NOT NULL,
	"last_seen" timestamp with time zone,
	CONSTRAINT "member_activity_ranks_workspace_id_member_id_pk" PRIMARY KEY("workspace_id","member_id"),
	CONSTRAINT "member_activity_ranks_nonnegative" CHECK ("member_activity_ranks"."n" >= 0)
);
--> statement-breakpoint
ALTER TABLE "member_activity_ranks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "member_activity_ranks" ADD CONSTRAINT "member_activity_ranks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_activity_ranks" ADD CONSTRAINT "member_activity_ranks_workspace_id_member_id_members_workspace_id_id_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_activity_ranks_order_idx" ON "member_activity_ranks" USING btree ("workspace_id","n" DESC NULLS LAST,"last_seen" DESC NULLS LAST,"member_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "member_activity_ranks" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE public.member_activity_ranks FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.member_activity_ranks TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, DELETE ON public.member_activity_ranks TO ocmgr_redactor;
--> statement-breakpoint
COMMENT ON TABLE public.member_activity_ranks IS 'Latest positive per-member twelve-week activity ranking, diff-refreshed hourly per tenant; only changed rows are written and obsolete rows removed; no history. Erasure immediately deletes affected members and historical/current erased-account holders. Counts and histograms shown by the member list remain live. No credentials.';
