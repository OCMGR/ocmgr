-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_pending_walk_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "sink_receipts_sink_expiry_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_sink_walk_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_pending_walk_idx" ON "sink_deliveries" USING btree ("workspace_id","created_at","id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_receipts_sink_expiry_idx" ON "sink_event_receipts" USING btree ("workspace_id","sink_id","created_at","id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_sink_walk_idx" ON "outbound_events" USING btree ("workspace_id","created_at","id");
