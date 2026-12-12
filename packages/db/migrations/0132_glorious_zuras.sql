CREATE TABLE "community_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"thread_ref" text NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone,
	"timezone" text,
	"venue" text NOT NULL,
	"platform" text,
	"url" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_events_connection_external_key" UNIQUE("connection_id","external_id")
);
--> statement-breakpoint
ALTER TABLE "community_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "community_events" ADD CONSTRAINT "community_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_events" ADD CONSTRAINT "community_events_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "community_events" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE community_events FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON community_events TO ocmgr_app;
GRANT SELECT ON community_events TO ocmgr_analytics;
COMMENT ON TABLE community_events IS 'Non-personal source event metadata, upserted current state rather than append-only observations; retained with its connection and untouched by member erasure.';
CREATE VIEW analytics.events WITH (security_barrier=true) AS
 SELECT e.id AS event_id, e.connection_id, c.kind::text AS source, e.title,
 e.starts_at, e.ends_at, e.venue, e.platform, e.status,
 md5(e.connection_id::text || ':' || e.thread_ref) AS thread_id
 FROM public.community_events e JOIN public.connections c ON c.id=e.connection_id;
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
GRANT SELECT ON analytics.events TO ocmgr_analyst;
ALTER VIEW analytics.events OWNER TO ocmgr_analytics;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
