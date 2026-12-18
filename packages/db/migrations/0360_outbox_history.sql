-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "destination_held_deliveries_outbox_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "destination_held_deliveries_outbox_idx" ON "destination_held_deliveries" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "routine_deliveries_outbox_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "routine_deliveries_outbox_idx" ON "routine_deliveries" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "routine_deliveries_outbox_failed_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "routine_deliveries_outbox_failed_idx" ON "routine_deliveries" USING btree ("workspace_id","created_at","id") WHERE status = 'failed';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_outbox_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_outbox_idx" ON "sink_deliveries" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_outbox_failed_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_outbox_failed_idx" ON "sink_deliveries" USING btree ("workspace_id","created_at","id") WHERE status = 'failed';