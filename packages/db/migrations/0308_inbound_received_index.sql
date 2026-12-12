-- ocmgr:no-transaction
-- The worker's inbound pending gauges read only undelivered rows, never the
-- 30-day transport log. A cancelled concurrent build can leave an invalid
-- index, so a retry drops it first.
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_received_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_received_idx" ON "inbound_events" USING btree ("received_at") WHERE status = 'received';
