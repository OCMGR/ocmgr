CREATE TABLE "activity_contexts" (
	"activity_event_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"scope_hash" text NOT NULL,
	"content_hash" text NOT NULL,
	"kind" text,
	"target_content_hash" text,
	"target_identity_hash" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"author_redacted_at" timestamp with time zone,
	"target_redacted_at" timestamp with time zone,
	CONSTRAINT "activity_contexts_version" CHECK (version = 1),
	CONSTRAINT "activity_contexts_kind" CHECK (kind in ('reply', 'root_response', 'answer')),
	CONSTRAINT "activity_contexts_hashes" CHECK (scope_hash ~ '^[0-9a-f]{64}$'
      and content_hash ~ '^[0-9a-f]{64}$'
      and (target_content_hash is null or target_content_hash ~ '^[0-9a-f]{64}$')
      and (target_identity_hash is null or target_identity_hash ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "activity_contexts_target" CHECK ((kind is null and target_content_hash is null and target_identity_hash is null and target_redacted_at is null)
      or (kind is not null and (target_content_hash is not null or target_identity_hash is not null or target_redacted_at is not null))),
	CONSTRAINT "activity_contexts_erasure" CHECK ((author_redacted_at is null and target_redacted_at is null)
      or (target_content_hash is null and target_identity_hash is null))
);
--> statement-breakpoint
ALTER TABLE "activity_contexts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_contexts" ADD CONSTRAINT "activity_contexts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_contexts" ADD CONSTRAINT "activity_contexts_activity_fk" FOREIGN KEY ("workspace_id","activity_event_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_contexts_content_idx" ON "activity_contexts" USING btree ("workspace_id","scope_hash","content_hash");--> statement-breakpoint
CREATE INDEX "activity_contexts_target_content_idx" ON "activity_contexts" USING btree ("workspace_id","scope_hash","target_content_hash") WHERE target_content_hash is not null;--> statement-breakpoint
CREATE INDEX "activity_contexts_target_identity_idx" ON "activity_contexts" USING btree ("workspace_id","scope_hash","target_identity_hash") WHERE target_identity_hash is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "activity_contexts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE activity_contexts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON activity_contexts TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON activity_contexts TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (target_content_hash, target_identity_hash, author_redacted_at, target_redacted_at) ON activity_contexts TO ocmgr_redactor;--> statement-breakpoint
CREATE TRIGGER activity_contexts_no_delete BEFORE DELETE ON activity_contexts FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER activity_contexts_no_truncate BEFORE TRUNCATE ON activity_contexts FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION activity_contexts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user <> 'ocmgr_redactor'
    OR ROW(NEW.activity_event_id, NEW.workspace_id, NEW.version, NEW.scope_hash, NEW.content_hash, NEW.kind, NEW.created_at)
       IS DISTINCT FROM ROW(OLD.activity_event_id, OLD.workspace_id, OLD.version, OLD.scope_hash, OLD.content_hash, OLD.kind, OLD.created_at)
    OR (NEW.target_content_hash IS NOT NULL AND NEW.target_content_hash IS DISTINCT FROM OLD.target_content_hash)
    OR (NEW.target_identity_hash IS NOT NULL AND NEW.target_identity_hash IS DISTINCT FROM OLD.target_identity_hash)
    OR (OLD.author_redacted_at IS NOT NULL AND NEW.author_redacted_at IS DISTINCT FROM OLD.author_redacted_at)
    OR (OLD.target_redacted_at IS NOT NULL AND NEW.target_redacted_at IS DISTINCT FROM OLD.target_redacted_at)
    OR (NEW.author_redacted_at IS NULL AND NEW.target_redacted_at IS NULL)
  THEN
    RAISE EXCEPTION 'activity context is immutable except for irreversible endpoint erasure' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER activity_contexts_guard BEFORE UPDATE ON activity_contexts FOR EACH ROW EXECUTE FUNCTION activity_contexts_guard();
