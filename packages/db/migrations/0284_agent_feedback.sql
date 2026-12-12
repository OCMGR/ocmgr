CREATE TABLE "agent_feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"type" text NOT NULL,
	"impact" text NOT NULL,
	"message" text NOT NULL,
	"task" text,
	"expected" text,
	"actual" text,
	"tools" text[] DEFAULT '{}'::text[] NOT NULL,
	"agent_name" text,
	"agent_model" text,
	"surface" text NOT NULL,
	"created_by_type" "actor_type" DEFAULT 'system' NOT NULL,
	"created_by_id" text,
	"client_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_feedback_type" CHECK (type in ('bug', 'friction', 'feature_request', 'docs', 'other')),
	CONSTRAINT "agent_feedback_impact" CHECK (impact in ('blocked', 'worked_around', 'minor', 'none')),
	CONSTRAINT "agent_feedback_surface" CHECK (surface in ('mcp', 'rest', 'cli', 'web')),
	CONSTRAINT "agent_feedback_message_length" CHECK (length(message) between 1 and 4000)
);
--> statement-breakpoint
ALTER TABLE "agent_feedback" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_feedback" ADD CONSTRAINT "agent_feedback_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_feedback_created_idx" ON "agent_feedback" USING btree ("workspace_id","created_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_feedback" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE agent_feedback FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_feedback TO ocmgr_app;--> statement-breakpoint
CREATE TRIGGER agent_feedback_immutable BEFORE UPDATE OR DELETE ON agent_feedback FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER agent_feedback_no_truncate BEFORE TRUNCATE ON agent_feedback FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();
