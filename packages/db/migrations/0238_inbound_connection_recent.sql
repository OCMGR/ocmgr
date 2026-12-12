-- ocmgr:no-transaction
-- Per-connection reads of recent deliveries for the Sources list (CF-gjkokahc). Built
-- concurrently so a large inbound_events table keeps taking deliveries; an interrupted
-- build leaves an invalid index, which the DROP clears on retry.
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_connection_recent_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_connection_recent_idx" ON "inbound_events" USING btree ("workspace_id","connection_id","received_at" DESC NULLS LAST,"id");
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_failed_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_failed_idx" ON "inbound_events" USING btree ("workspace_id","connection_id","received_at") WHERE status = 'failed';
