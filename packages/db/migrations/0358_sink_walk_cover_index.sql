-- ocmgr:no-transaction
-- Restart an interrupted concurrent build instead of keeping an invalid index.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_sink_walk_cover_idx";--> statement-breakpoint
-- Drizzle 0.45 cannot represent INCLUDE; the schema/snapshot retain the key columns.
CREATE INDEX CONCURRENTLY "outbound_events_sink_walk_cover_idx" ON "outbound_events" USING btree ("workspace_id","created_at","id") INCLUDE ("topic");--> statement-breakpoint
-- Retire the predecessor only after its covering successor is valid.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_sink_walk_idx";
