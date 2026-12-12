-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "routine_deliveries_event_pending_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "routine_deliveries_event_pending_idx" ON "routine_deliveries" USING btree ("workspace_id","event_id") WHERE status in ('pending', 'sending');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "deliveries_event_pending_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "deliveries_event_pending_idx" ON "deliveries" USING btree ("workspace_id","event_id") WHERE status = 'pending' and event_id is not null;
