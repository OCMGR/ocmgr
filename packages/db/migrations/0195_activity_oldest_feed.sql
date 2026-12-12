-- ocmgr:no-transaction
-- Oldest-first activity keeps both time and id ascending. Reversing the
-- newest-first index reverses id order, forcing a full-history sort.
DROP INDEX CONCURRENTLY IF EXISTS "activity_events_oldest_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "activity_events_oldest_idx" ON "activity_events" USING btree ("workspace_id","occurred_at","id");
