-- ocmgr:no-transaction
-- Drop an invalid index left by an interrupted concurrent build before retrying.
DROP INDEX CONCURRENTLY IF EXISTS "identities_source_external_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "identities_source_external_idx" ON "identities" USING btree ("workspace_id","source_kind","external_id");
