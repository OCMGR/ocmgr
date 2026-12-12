CREATE TABLE "piece_states" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"next_poll_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	CONSTRAINT "piece_states_workspace_id_connection_id_pk" PRIMARY KEY("workspace_id","connection_id")
);
--> statement-breakpoint
ALTER TABLE "piece_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "piece_store" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	CONSTRAINT "piece_store_workspace_id_connection_id_key_pk" PRIMARY KEY("workspace_id","connection_id","key")
);
--> statement-breakpoint
ALTER TABLE "piece_store" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ops"."pieces_installed" (
	"name" text NOT NULL,
	"version" text NOT NULL,
	"integrity" text NOT NULL,
	"licence" text NOT NULL,
	"tree_hash" text NOT NULL,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	CONSTRAINT "pieces_installed_name_version_pk" PRIMARY KEY("name","version")
);
--> statement-breakpoint
ALTER TABLE "piece_states" ADD CONSTRAINT "piece_states_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "piece_states" ADD CONSTRAINT "piece_states_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "piece_store" ADD CONSTRAINT "piece_store_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "piece_store" ADD CONSTRAINT "piece_store_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "piece_states_due_idx" ON "piece_states" USING btree ("next_poll_at");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "piece_states" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "piece_store" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE piece_states FORCE ROW LEVEL SECURITY;
ALTER TABLE piece_store FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON piece_states,piece_store TO ocmgr_app;
GRANT SELECT ON ops.pieces_installed TO ocmgr_app;
GRANT SELECT (workspace_id,connection_id,next_poll_at) ON piece_states TO ocmgr_sweeper;
CREATE POLICY pieces_recovery ON piece_states FOR SELECT TO ocmgr_sweeper USING (true);
