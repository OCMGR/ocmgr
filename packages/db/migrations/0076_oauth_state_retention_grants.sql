-- ADR 0026 / CF-nkekssuu: authorization-attempt metadata is retained for
-- thirty days AFTER expiry, whether consumed or abandoned. This exception
-- touches no observations, audit events or other history. The app keeps its
-- existing SELECT/INSERT and consumed_at/verifier_enc UPDATE grants, not DELETE.
GRANT SELECT (id, expires_at) ON oauth_states TO ocmgr_sweeper;
--> statement-breakpoint
GRANT DELETE ON oauth_states TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY oauth_retention_scan ON oauth_states
  FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
CREATE POLICY oauth_retention ON oauth_states
  FOR DELETE TO ocmgr_sweeper USING (expires_at < now() - interval '30 days');
--> statement-breakpoint
-- AND with every permissive policy, including tenant_isolation when a caller
-- sets app.workspace_id. No UPDATE, ciphertext, session or state-hash access.
CREATE POLICY oauth_retention_bound ON oauth_states AS RESTRICTIVE
  FOR DELETE TO ocmgr_sweeper USING (expires_at < now() - interval '30 days');