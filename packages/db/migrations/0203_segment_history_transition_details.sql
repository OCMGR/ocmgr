ALTER TABLE "segment_memberships" ADD COLUMN "change" jsonb;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "size_after" integer;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "left_change" jsonb;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "left_size_after" integer;
--> statement-breakpoint
-- Membership rows contain both ends of an interval. Preserve entry details
-- when a departure is written; no backfill can establish historical causes.
GRANT UPDATE (change, size_after, left_change, left_size_after) ON segment_memberships TO ocmgr_app;
