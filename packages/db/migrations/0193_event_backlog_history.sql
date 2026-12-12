-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_unpublished_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_unpublished_idx" ON "outbound_events" USING btree ("workspace_id") WHERE published_at is null and unpublished_at is not null;
