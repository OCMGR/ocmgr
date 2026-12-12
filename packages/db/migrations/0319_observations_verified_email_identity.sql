-- ocmgr:no-transaction
-- Connection counts read distinct verified-email identities on every Home load.
-- This partial index avoids probing the full observation history per account.
-- A cancelled concurrent build can leave an invalid index, so a retry drops it first.
DROP INDEX CONCURRENTLY IF EXISTS "observations_verified_email_identity_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "observations_verified_email_identity_idx" ON "observations" USING btree ("workspace_id","identity_id") WHERE field = 'email' and verified and value is not null;
