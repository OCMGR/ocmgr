ALTER TABLE "segment_memberships" DROP CONSTRAINT "segment_memberships_kind";--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD CONSTRAINT "segment_memberships_kind" CHECK (kind in ('filter', 'explicit', 'both')) NOT VALID;
--> statement-breakpoint
-- Membership reasons may change without rewriting entry time or status.
GRANT UPDATE ("kind") ON "segment_memberships" TO ocmgr_app;
