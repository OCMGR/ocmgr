CREATE TABLE "identity_quiz_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"course_id" text,
	"quiz_id" text,
	"attempt_id" text,
	"attempt_created_at" timestamp with time zone,
	"result" text,
	"observed_at" timestamp with time zone,
	"redacted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "identity_quiz_results" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "identity_quiz_results" ADD CONSTRAINT "identity_quiz_results_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_quiz_results" ADD CONSTRAINT "identity_quiz_results_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_quiz_results" ADD CONSTRAINT "identity_quiz_results_workspace_id_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "identity_quiz_results_source_key" ON "identity_quiz_results" USING btree ("workspace_id","connection_id","identity_id","course_id","quiz_id");--> statement-breakpoint
CREATE INDEX "identity_quiz_results_identity_idx" ON "identity_quiz_results" USING btree ("workspace_id","identity_id","observed_at" DESC NULLS LAST,"course_id","quiz_id") WHERE "identity_quiz_results"."redacted_at" is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "identity_quiz_results" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE identity_quiz_results FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON identity_quiz_results TO ocmgr_app;
GRANT UPDATE(attempt_id, attempt_created_at, result, observed_at) ON identity_quiz_results TO ocmgr_app;
GRANT SELECT ON identity_quiz_results TO ocmgr_redactor;
GRANT UPDATE(course_id, quiz_id, attempt_id, attempt_created_at, result, observed_at, redacted_at) ON identity_quiz_results TO ocmgr_redactor;
CREATE TRIGGER identity_quiz_results_no_delete BEFORE DELETE ON identity_quiz_results FOR EACH ROW EXECUTE FUNCTION history_immutable();
CREATE FUNCTION identity_quiz_results_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identities WHERE id=NEW.identity_id AND connection_id=NEW.connection_id) THEN
    RAISE EXCEPTION 'Quiz result identity must belong to its connection';
  END IF;
  IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Erased quiz results cannot be restored';
  END IF;
  IF current_user='ocmgr_redactor' THEN
    IF NEW.course_id IS NOT NULL OR NEW.quiz_id IS NOT NULL OR NEW.attempt_id IS NOT NULL
      OR NEW.attempt_created_at IS NOT NULL OR NEW.result IS NOT NULL
      OR NEW.observed_at IS NOT NULL OR NEW.redacted_at IS NULL THEN
      RAISE EXCEPTION 'The redactor may only erase quiz results';
    END IF;
  ELSE
    IF NEW.redacted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Quiz result erasure requires redactor';
    END IF;
    IF NEW.course_id IS NULL OR NEW.quiz_id IS NULL OR NEW.attempt_id IS NULL
      OR NEW.attempt_created_at IS NULL OR NEW.observed_at IS NULL
      OR NEW.course_id = '' OR NEW.quiz_id = '' OR NEW.attempt_id = ''
      OR NEW.attempt_created_at > NEW.observed_at
      OR (NEW.result IS NOT NULL AND NEW.result NOT IN ('passed', 'failed')) THEN
      RAISE EXCEPTION 'Quiz results require provider identifiers and valid observation metadata';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER identity_quiz_results_guard BEFORE INSERT OR UPDATE ON identity_quiz_results FOR EACH ROW EXECUTE FUNCTION identity_quiz_results_guard();
