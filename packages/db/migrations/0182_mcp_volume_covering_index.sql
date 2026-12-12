-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_volume_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_volume_idx" ON "outbound_events" USING btree ("workspace_id","occurred_at","topic");