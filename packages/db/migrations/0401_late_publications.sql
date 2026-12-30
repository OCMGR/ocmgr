-- ocmgr:no-transaction
-- Events published more than 15 minutes after they were recorded, by when they
-- were published. Switching a destination off reads it to hold the ones Outpost
-- had not attempted yet. Publishing writes this table all the time, so the index
-- builds concurrently; few rows qualify, so it costs an ordinary publish nothing.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_publications_late_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_publications_late_idx" ON "outbound_publications" USING btree ("workspace_id","published_at") WHERE published_at - created_at > interval '15 minutes';
