CREATE TABLE "notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"member_id" uuid,
	"segment_id" uuid,
	"body" text,
	"request_id" text NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'system' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "notes_request_key" UNIQUE("workspace_id","request_id"),
	CONSTRAINT "notes_one_target" CHECK ((member_id is null) <> (segment_id is null)),
	CONSTRAINT "notes_body_length" CHECK (body is null or length(body) between 1 and 8192),
	CONSTRAINT "notes_request_length" CHECK (length(request_id) between 1 and 256)
);
--> statement-breakpoint
ALTER TABLE "notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "segment_members" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspace_id_member_id_members_workspace_id_id_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_workspace_id_segment_id_segments_workspace_id_id_fk" FOREIGN KEY ("workspace_id","segment_id") REFERENCES "public"."segments"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notes_member_idx" ON "notes" USING btree ("workspace_id","member_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notes_segment_idx" ON "notes" USING btree ("workspace_id","segment_id","created_at","id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notes" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE notes FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON notes TO ocmgr_app;
GRANT UPDATE (member_id) ON notes TO ocmgr_app;
GRANT SELECT ON notes TO ocmgr_redactor;
GRANT UPDATE (body, redacted_at) ON notes TO ocmgr_redactor;
CREATE FUNCTION notes_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.redacted_at IS NOT NULL AND (NEW.body IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'Erased notes cannot be restored';
 END IF;
 IF current_user = 'ocmgr_redactor' AND (NEW.body IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'The redactor may only clear note text';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER notes_redaction_guard BEFORE UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION notes_redaction_guard();
