-- ocmgr:no-transaction
-- Restart an interrupted concurrent build instead of keeping an invalid index.
DROP INDEX CONCURRENTLY IF EXISTS "destination_held_deliveries_attempted_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "destination_held_deliveries_attempted_idx" ON "destination_held_deliveries" USING btree ("workspace_id","destination_id","event_id") WHERE state = 'attempted';
