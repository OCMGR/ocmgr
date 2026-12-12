CREATE TABLE "ephemeral_refs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"token" text NOT NULL,
	"server_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value_enc" "bytea" NOT NULL,
	"value_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT clock_timestamp() + interval '24 hours' NOT NULL,
	CONSTRAINT "ephemeral_refs_kind" CHECK ("ephemeral_refs"."kind" in ('email', 'phone')),
	CONSTRAINT "ephemeral_refs_token" CHECK ("ephemeral_refs"."token" ~ '^[A-Za-z0-9_-]{22,64}$')
);
--> statement-breakpoint
ALTER TABLE "ephemeral_refs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gateway_servers" ALTER COLUMN "url" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD COLUMN "kind" text DEFAULT 'mcp' NOT NULL;--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD COLUMN "connection_id" uuid;--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD COLUMN "mapping" text;--> statement-breakpoint
ALTER TABLE "ephemeral_refs" ADD CONSTRAINT "ephemeral_refs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ephemeral_refs" ADD CONSTRAINT "ephemeral_refs_workspace_id_server_id_gateway_servers_workspace_id_id_fk" FOREIGN KEY ("workspace_id","server_id") REFERENCES "public"."gateway_servers"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ephemeral_refs_token_idx" ON "ephemeral_refs" USING btree ("workspace_id","token");--> statement-breakpoint
CREATE INDEX "ephemeral_refs_value_idx" ON "ephemeral_refs" USING btree ("workspace_id","server_id","value_hash");--> statement-breakpoint
CREATE INDEX "ephemeral_refs_expiry_idx" ON "ephemeral_refs" USING btree ("expires_at","id");--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD CONSTRAINT "gateway_servers_workspace_id_connection_id_connections_workspace_id_id_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "gateway_servers" VALIDATE CONSTRAINT "gateway_servers_workspace_id_connection_id_connections_workspace_id_id_fk";--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD CONSTRAINT "gateway_servers_kind" CHECK ("gateway_servers"."kind" in ('mcp', 'piece')) NOT VALID;--> statement-breakpoint
ALTER TABLE "gateway_servers" VALIDATE CONSTRAINT "gateway_servers_kind";--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD CONSTRAINT "gateway_servers_target" CHECK (("gateway_servers"."kind"='mcp' and "gateway_servers"."url" <> '' and "gateway_servers"."connection_id" is null and "gateway_servers"."mapping" is null) or ("gateway_servers"."kind"='piece' and "gateway_servers"."url"='' and "gateway_servers"."connection_id" is not null and "gateway_servers"."mapping" is not null and "gateway_servers"."auth_mode"='none')) NOT VALID;--> statement-breakpoint
ALTER TABLE "gateway_servers" VALIDATE CONSTRAINT "gateway_servers_target";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "ephemeral_refs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE ephemeral_refs FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON ephemeral_refs TO ocmgr_app;
GRANT SELECT, DELETE ON ephemeral_refs TO ocmgr_redactor;
GRANT SELECT (workspace_id, master_key_id, wrapped_dek) ON workspace_keys TO ocmgr_redactor;
GRANT SELECT (id, expires_at), DELETE ON ephemeral_refs TO ocmgr_sweeper;
CREATE POLICY ephemeral_refs_sweep_read ON ephemeral_refs FOR SELECT TO ocmgr_sweeper USING (expires_at < now());
CREATE POLICY ephemeral_refs_sweep_delete ON ephemeral_refs FOR DELETE TO ocmgr_sweeper USING (expires_at < now());
