ALTER TABLE "oauth_states" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON "oauth_states" TO ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("consumed_at", "verifier_enc") ON "oauth_states" TO ocmgr_app;
--> statement-breakpoint
-- Doctor must also find a workspace whose key row is missing. IDs only.
GRANT SELECT ("id") ON "workspaces" TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY "vault_workspace_sweep" ON "workspaces" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
REVOKE SELECT ("workspace_id") ON "workspace_keys" FROM ocmgr_sweeper;
--> statement-breakpoint
DROP POLICY "vault_key_sweep" ON "workspace_keys";
