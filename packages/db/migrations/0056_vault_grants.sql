-- Vault ciphertext and wrapped keys stay behind tenant RLS. No DELETE grant.
ALTER TABLE "workspace_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "vault_canary" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "workspace_keys", "vault_canary" TO ocmgr_app;
--> statement-breakpoint
-- Rotation/doctor discover IDs only, then open db.tenant() for every read/write.
GRANT SELECT ("workspace_id") ON "workspace_keys" TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY "vault_key_sweep" ON "workspace_keys" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
