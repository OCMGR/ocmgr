CREATE TABLE "identity_gamification" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"stats" jsonb,
	"observed_at" timestamp with time zone,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "identity_gamification_workspace_id_connection_id_identity_id_pk" PRIMARY KEY("workspace_id","connection_id","identity_id")
);
--> statement-breakpoint
ALTER TABLE "identity_gamification" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "identity_gamification" ADD CONSTRAINT "identity_gamification_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_gamification" ADD CONSTRAINT "identity_gamification_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_gamification" ADD CONSTRAINT "identity_gamification_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_gamification_identity_idx" ON "identity_gamification" USING btree ("workspace_id","identity_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "identity_gamification" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE identity_gamification FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON identity_gamification TO ocmgr_app;
GRANT UPDATE(stats, observed_at) ON identity_gamification TO ocmgr_app;
GRANT SELECT ON identity_gamification TO ocmgr_redactor;
GRANT UPDATE(stats, observed_at, redacted_at) ON identity_gamification TO ocmgr_redactor;
CREATE TRIGGER identity_gamification_no_delete BEFORE DELETE ON identity_gamification FOR EACH ROW EXECUTE FUNCTION history_immutable();
CREATE FUNCTION identity_gamification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identities WHERE id=NEW.identity_id AND connection_id=NEW.connection_id) THEN
    RAISE EXCEPTION 'Gamification identity must belong to its connection';
  END IF;
  IF NEW.redacted_at IS NULL AND NEW.observed_at IS NULL THEN
    RAISE EXCEPTION 'Gamification snapshot requires its observation time';
  END IF;
  IF NEW.stats IS NOT NULL AND jsonb_typeof(NEW.stats) <> 'object' THEN
    RAISE EXCEPTION 'Gamification stats must be an object or unavailable';
  END IF;
  IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Erased gamification cannot be restored';
  END IF;
  IF current_user='ocmgr_redactor' AND (NEW.stats IS NOT NULL OR NEW.observed_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN
    RAISE EXCEPTION 'The redactor may only erase gamification';
  END IF;
  IF NEW.redacted_at IS NOT NULL AND current_user <> 'ocmgr_redactor' THEN
    RAISE EXCEPTION 'Gamification erasure requires redactor';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER identity_gamification_guard BEFORE INSERT OR UPDATE ON identity_gamification FOR EACH ROW EXECUTE FUNCTION identity_gamification_guard();
