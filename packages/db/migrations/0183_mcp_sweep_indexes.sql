-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "mcp_event_deliveries_unpublished_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "mcp_event_deliveries_retention_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_event_deliveries_retention_idx" ON "mcp_event_deliveries" USING btree (coalesce("published_at", "failed_at"));--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_event_deliveries_unpublished_idx" ON "mcp_event_deliveries" USING btree ("workspace_id","principal","last_attempt_at" NULLS FIRST,"event_id") WHERE "mcp_event_deliveries"."published_at" is null and "mcp_event_deliveries"."failed_at" is null;
--> statement-breakpoint
DROP POLICY IF EXISTS mcp_delivery_retention ON mcp_event_deliveries;
CREATE POLICY mcp_delivery_retention ON mcp_event_deliveries FOR DELETE TO ocmgr_sweeper
USING (coalesce(published_at, failed_at) < now() - interval '30 days');
