-- ocmgr:no-transaction
ALTER TABLE "destination_holds" ADD COLUMN IF NOT EXISTS "recorded_through_created_at" timestamp with time zone;--> statement-breakpoint
-- A failed concurrent build may leave an invalid index; retry from scratch.
DROP INDEX CONCURRENTLY IF EXISTS "destination_held_deliveries_erasure_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "destination_held_deliveries_erasure_idx" ON "destination_held_deliveries" USING btree ("workspace_id","hold_id","state","created_at","id") WHERE topic = 'member.redacted';
