-- ocmgr:no-transaction
-- Drop on retry also removes an invalid index left by an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "migration_pages_pending_expiry_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "migration_pages_pending_expiry_idx" ON "migration_pages" USING btree ("created_at","id") WHERE payload_expired_at is null;
