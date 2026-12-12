CREATE TABLE "thread_facts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"thread_ref" text NOT NULL,
	"title" text,
	"url" text,
	"answered_at" timestamp with time zone,
	"answer_count" integer DEFAULT 0 NOT NULL,
	"origin" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"root_identity_id" uuid,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "thread_facts_thread_key" UNIQUE("workspace_id","connection_id","thread_ref"),
	CONSTRAINT "thread_facts_origin" CHECK (origin in ('slack','site')),
	CONSTRAINT "thread_facts_source" CHECK (source in ('tightknit')),
	CONSTRAINT "thread_facts_answer_count" CHECK (answer_count >= 0),
	CONSTRAINT "thread_facts_erasure" CHECK (redacted_at is null or (title is null and url is null))
);
--> statement-breakpoint
ALTER TABLE "thread_facts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "thread_facts" ADD CONSTRAINT "thread_facts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_facts" ADD CONSTRAINT "thread_facts_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread_facts" ADD CONSTRAINT "thread_facts_workspace_id_root_identity_id_identities_workspace_id_id_fk" FOREIGN KEY ("workspace_id","root_identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "thread_facts_root_identity_idx" ON "thread_facts" USING btree ("workspace_id","root_identity_id") WHERE root_identity_id is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "thread_facts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE thread_facts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON thread_facts TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON thread_facts TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (title, url, redacted_at) ON thread_facts TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT ON thread_facts TO ocmgr_analytics;--> statement-breakpoint
CREATE TRIGGER thread_facts_no_delete BEFORE DELETE ON thread_facts FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER thread_facts_no_truncate BEFORE TRUNCATE ON thread_facts FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION thread_facts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL OR NEW.workspace_id <> OLD.workspace_id OR NEW.connection_id <> OLD.connection_id OR NEW.thread_ref <> OLD.thread_ref THEN
    RAISE EXCEPTION 'thread fact identity and erasure are final' USING ERRCODE='insufficient_privilege';
  END IF;
  IF NEW.redacted_at IS NOT NULL AND current_user <> 'ocmgr_redactor' THEN
    RAISE EXCEPTION 'thread fact erasure requires redactor' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER thread_facts_guard BEFORE UPDATE ON thread_facts FOR EACH ROW EXECUTE FUNCTION thread_facts_guard();--> statement-breakpoint
COMMENT ON TABLE thread_facts IS 'What a source reports about a conversation (title, URL, answered state, origin); upserted current state rather than append-only observations. redact_member() nulls title and url when the root author is erased, and the row is then final. Retained with its connection.';--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE VIEW analytics.threads WITH (security_barrier=true) AS
 SELECT md5(t.connection_id::text || ':' || t.thread_ref) AS thread_id, t.connection_id,
 c.kind::text AS source, t.origin, t.title, t.posted_at, (t.answered_at IS NOT NULL) AS answered,
 coalesce(m.is_team, false) AS is_team
 FROM public.thread_facts t
 JOIN public.connections c ON c.id=t.connection_id
 LEFT JOIN public.identities i ON i.id=t.root_identity_id
 LEFT JOIN analytics.members m ON m.member_id=i.member_id
 WHERE t.root_identity_id IS NULL OR m.member_id IS NOT NULL;--> statement-breakpoint
ALTER VIEW analytics.threads OWNER TO ocmgr_analytics;--> statement-breakpoint
GRANT SELECT ON analytics.threads TO ocmgr_analyst;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
