-- ocmgr:no-transaction
-- Retry interrupted builds; failed rows must not lengthen delivery discovery.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_publications_delivery_pending_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_publications_delivery_pending_idx" ON "outbound_publications" USING btree ("workspace_id","created_at") WHERE status = 'pending' and published_at is null and unpublished_at is null;
