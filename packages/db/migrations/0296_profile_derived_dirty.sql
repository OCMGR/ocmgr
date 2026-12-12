-- ocmgr:no-transaction
-- Durable derived-profile work for shared ingest; additive and nullable.
ALTER TABLE "members" ADD COLUMN IF NOT EXISTS "derived_dirty_at" timestamp with time zone;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "members_derived_dirty_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "members_derived_dirty_idx" ON "members" USING btree ("workspace_id","derived_dirty_at","id") WHERE "members"."derived_dirty_at" is not null;
--> statement-breakpoint
GRANT UPDATE (derived_dirty_at) ON members TO ocmgr_app;
