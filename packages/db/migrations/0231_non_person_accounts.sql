CREATE TABLE "non_person_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"external_id" text,
	"evidence" text,
	"evidence_at" timestamp with time zone,
	"classified_at" timestamp with time zone,
	"cleared_at" timestamp with time zone,
	"cleared_by" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"redacted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "non_person_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "non_person_accounts" ADD CONSTRAINT "non_person_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "non_person_accounts" ADD CONSTRAINT "non_person_accounts_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "non_person_accounts_source_key" ON "non_person_accounts" USING btree ("workspace_id","connection_id","external_id");--> statement-breakpoint
CREATE INDEX "non_person_accounts_active_idx" ON "non_person_accounts" USING btree ("workspace_id","connection_id","external_id") WHERE "non_person_accounts"."classified_at" is not null and "non_person_accounts"."cleared_at" is null and "non_person_accounts"."redacted_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "non_person_accounts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE non_person_accounts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON non_person_accounts TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (evidence, evidence_at, classified_at, cleared_at, cleared_by) ON non_person_accounts TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON non_person_accounts TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (external_id, evidence, evidence_at, classified_at, cleared_at, cleared_by, redacted_at) ON non_person_accounts TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT ON non_person_accounts TO ocmgr_analytics;--> statement-breakpoint
CREATE TRIGGER non_person_accounts_no_delete BEFORE DELETE ON non_person_accounts FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION non_person_accounts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'An erased account classification cannot change';
  END IF;
  IF current_user='ocmgr_redactor' THEN
    IF NEW.external_id IS NOT NULL OR NEW.evidence IS NOT NULL OR NEW.evidence_at IS NOT NULL
      OR NEW.classified_at IS NOT NULL OR NEW.cleared_at IS NOT NULL OR NEW.cleared_by IS NOT NULL
      OR NEW.redacted_at IS NULL THEN
      RAISE EXCEPTION 'The redactor may only erase an account classification';
    END IF;
  ELSIF NEW.redacted_at IS NOT NULL OR NEW.external_id IS NULL OR NEW.external_id = ''
    OR NEW.evidence IS NULL OR NEW.evidence NOT IN ('bot', 'person') OR NEW.evidence_at IS NULL
    OR (NEW.cleared_at IS NULL) <> (NEW.cleared_by IS NULL)
    OR NEW.cleared_by NOT IN ('person', 'evidence') THEN
    RAISE EXCEPTION 'An account classification requires an account, evidence and a consistent clearing';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER non_person_accounts_guard BEFORE INSERT OR UPDATE ON non_person_accounts FOR EACH ROW EXECUTE FUNCTION non_person_accounts_guard();--> statement-breakpoint
-- A member whose every account is classified is not in analytics at all, so every
-- view that joins analytics.members and every saved report leaves them out, while
-- is_team keeps meaning staff. A member counts again as soon as they hold an account
-- that is not classified. Wraps the current definition, as 0212 did, to keep its
-- columns, masking, owner and grants.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
DO $migration$
DECLARE
 view_id oid := pg_catalog.to_regclass('analytics.members');
 original_sql text;
 projection text;
BEGIN
 original_sql := pg_catalog.rtrim(pg_catalog.pg_get_viewdef(view_id, false), E' ;\n');
 SELECT pg_catalog.string_agg(pg_catalog.format('source.%I', a.attname), ', ' ORDER BY a.attnum)
   INTO projection
   FROM pg_catalog.pg_attribute a
   WHERE a.attrelid=view_id AND a.attnum>0 AND NOT a.attisdropped;
 EXECUTE pg_catalog.format(
   $view$CREATE OR REPLACE VIEW analytics.members WITH (security_barrier=true) AS SELECT %s FROM (%s) source
   WHERE source.member_id NOT IN (
     SELECT npi.member_id FROM public.identities npi
     WHERE npi.id = ANY(ARRAY(
       SELECT nci.id FROM public.non_person_accounts ncp
       JOIN public.identities nci ON nci.connection_id=ncp.connection_id AND nci.external_id=ncp.external_id
       WHERE ncp.classified_at IS NOT NULL AND ncp.cleared_at IS NULL AND ncp.redacted_at IS NULL AND ncp.evidence='bot'))
      AND NOT EXISTS (
       SELECT 1 FROM public.identities noi
       WHERE noi.workspace_id=npi.workspace_id AND noi.member_id=npi.member_id
        AND noi.id <> ALL(ARRAY(
          SELECT nci.id FROM public.non_person_accounts ncp
          JOIN public.identities nci ON nci.connection_id=ncp.connection_id AND nci.external_id=ncp.external_id
          WHERE ncp.classified_at IS NOT NULL AND ncp.cleared_at IS NULL AND ncp.redacted_at IS NULL AND ncp.evidence='bot'))
       OFFSET 0)
   )$view$,
   projection, original_sql);
END
$migration$;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
