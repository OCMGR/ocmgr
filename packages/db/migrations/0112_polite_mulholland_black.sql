ALTER TABLE "segment_members" ADD COLUMN "snoozed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "snoozed_until" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (snoozed_until) ON segment_members, segment_memberships TO ocmgr_app;
