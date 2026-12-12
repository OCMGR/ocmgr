CREATE TABLE "mcp_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"principal" text NOT NULL,
	"grant_id" text,
	"resource" text,
	"event_name" text NOT NULL,
	"arguments" jsonb NOT NULL,
	"callback_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD CONSTRAINT "mcp_subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_principal_idx" ON "mcp_subscriptions" USING btree ("workspace_id","principal","id");--> statement-breakpoint
CREATE INDEX "mcp_subscriptions_expiry_idx" ON "mcp_subscriptions" USING btree ("workspace_id","expires_at","id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_subscriptions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE mcp_subscriptions FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON mcp_subscriptions TO ocmgr_app;
--> statement-breakpoint
-- Authentication metadata is outside tenant RLS (ADR 0009). Expose only a
-- boolean for an existing subscription in the caller's current workspace;
-- never grant the app role access to auth tables or accept an arbitrary user.
CREATE FUNCTION mcp_subscription_authorized(subscription_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mcp_subscriptions s
    WHERE s.id = subscription_id
      AND s.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND (
        (s.principal LIKE 'api:%' AND EXISTS (
          SELECT 1 FROM public.api_keys k
          WHERE k.workspace_id = s.workspace_id AND k.id::text = substr(s.principal, 5)
            AND k.revoked_at IS NULL AND k.scopes && ARRAY['read','write','admin']::text[]
        )) OR
        (s.principal LIKE 'user:%' AND EXISTS (
          SELECT 1 FROM public.auth_member m JOIN public.auth_oauth_consent c
            ON c.user_id = m.user_id
          WHERE m.organization_id = s.workspace_id AND m.user_id = substr(s.principal, 6)
            AND m.role IN ('owner','member') AND c.id = s.grant_id
            AND c.resources @> jsonb_build_array(s.resource) AND c.scopes ? 'read'
        ))
      )
  );
$$;
REVOKE ALL ON FUNCTION mcp_subscription_authorized(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mcp_subscription_authorized(text) TO ocmgr_app;
