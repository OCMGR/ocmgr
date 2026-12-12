ALTER TABLE "segment_members" ADD COLUMN "set_by_type" "actor_type";--> statement-breakpoint
ALTER TABLE "segment_members" ADD COLUMN "set_by_id" text;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "set_by_type" "actor_type";--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "set_by_id" text;
--> statement-breakpoint
-- Existing statuses came from a write surface; preserve them as human choices.
UPDATE segment_members SET set_by_type = 'user' WHERE status IS NOT NULL;
--> statement-breakpoint
UPDATE segment_memberships SET set_by_type = 'user' WHERE status IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE (set_by_type, set_by_id) ON segment_members, segment_memberships TO ocmgr_app;
