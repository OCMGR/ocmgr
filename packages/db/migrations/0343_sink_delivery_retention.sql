-- ocmgr:no-transaction
-- A cancelled concurrent build can leave an invalid index; restart it safely.
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_retention_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_retention_idx" ON "sink_deliveries" USING btree ("workspace_id","updated_at","id") WHERE action = 'upsert' and status in ('sent', 'skipped', 'failed');
