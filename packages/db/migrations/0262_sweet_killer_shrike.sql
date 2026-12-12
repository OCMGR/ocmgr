CREATE TABLE "gateway_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"url" text NOT NULL,
	"auth_mode" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"credentials_enc" "bytea",
	"token_version" integer DEFAULT 0 NOT NULL,
	"created_by_type" "actor_type" NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "gateway_servers_slug" CHECK ("gateway_servers"."slug" ~ '^[a-z0-9-]{1,40}$'),
	CONSTRAINT "gateway_servers_auth_mode" CHECK ("gateway_servers"."auth_mode" in ('none', 'oauth2', 'cimd')),
	CONSTRAINT "gateway_servers_status" CHECK ("gateway_servers"."status" in ('pending', 'connected', 'needs_auth', 'error'))
);
--> statement-breakpoint
ALTER TABLE "gateway_servers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "oauth_states" ALTER COLUMN "connection_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "gateway_server_id" uuid;--> statement-breakpoint
ALTER TABLE "gateway_servers" ADD CONSTRAINT "gateway_servers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gateway_servers_workspace_id_id_idx" ON "gateway_servers" USING btree ("workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "gateway_servers_live_slug_idx" ON "gateway_servers" USING btree ("workspace_id","slug") WHERE "gateway_servers"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD CONSTRAINT "oauth_states_gateway_fk" FOREIGN KEY ("workspace_id","gateway_server_id") REFERENCES "public"."gateway_servers"("workspace_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "oauth_states" VALIDATE CONSTRAINT "oauth_states_gateway_fk";--> statement-breakpoint
ALTER TABLE "oauth_states" ADD CONSTRAINT "oauth_states_target" CHECK ((kind = 'gateway' and gateway_server_id is not null and connection_id is null) or (kind <> 'gateway' and connection_id is not null and gateway_server_id is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "oauth_states" VALIDATE CONSTRAINT "oauth_states_target";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "gateway_servers" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE gateway_servers FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON gateway_servers TO ocmgr_app;
