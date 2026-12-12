CREATE TABLE "note_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"note_id" uuid NOT NULL,
	"body" text,
	"mention_user_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"replaced_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "note_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspace_id_id_key" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_revisions" ADD CONSTRAINT "note_revisions_workspace_id_note_id_notes_workspace_id_id_fk" FOREIGN KEY ("workspace_id","note_id") REFERENCES "public"."notes"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_revisions_note_idx" ON "note_revisions" USING btree ("workspace_id","note_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "note_revisions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE note_revisions FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON note_revisions TO ocmgr_app;
GRANT SELECT ON note_revisions TO ocmgr_redactor;
GRANT UPDATE (body) ON note_revisions TO ocmgr_redactor;
GRANT UPDATE (body, mention_user_ids, edited_at, deleted_at) ON notes TO ocmgr_app;
CREATE FUNCTION note_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_user <> 'ocmgr_redactor' OR NEW.body IS NOT NULL THEN
  RAISE EXCEPTION 'Note revisions are immutable except for erasure';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER note_revision_guard BEFORE UPDATE ON note_revisions FOR EACH ROW EXECUTE FUNCTION note_revision_guard();
