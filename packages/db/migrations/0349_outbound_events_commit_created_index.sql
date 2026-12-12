-- ocmgr:no-transaction
-- The sink sweep seeks inside one commit in (created_at, id) order (#612 follow-up).
-- Retry interrupted builds: an invalid index from a failed CONCURRENTLY build is dropped first.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_commit_created_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_commit_created_idx" ON "outbound_events" USING btree ("workspace_id","commit_id","created_at","id") WHERE commit_id is not null;
