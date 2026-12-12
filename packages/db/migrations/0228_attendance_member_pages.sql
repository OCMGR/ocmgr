-- ocmgr:no-transaction
-- Retry an interrupted concurrent build without disturbing the existing identity index.
DROP INDEX CONCURRENTLY IF EXISTS "attendance_observations_identity_page_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "attendance_observations_identity_page_idx" ON "attendance_observations" USING btree ("workspace_id","identity_id","id") WHERE "attendance_observations"."redacted_at" is null;
