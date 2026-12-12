-- ocmgr:no-transaction
-- The default review queue must not sort every tied score before LIMIT.
-- Retry safely after an interrupted concurrent index build.
DROP INDEX CONCURRENTLY IF EXISTS "review_items_open_order_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "review_items_open_order_idx" ON "review_items" USING btree ("workspace_id","priority" DESC NULLS FIRST,"score" DESC NULLS FIRST,"a_identity_id","b_identity_id") WHERE status = 'open';
