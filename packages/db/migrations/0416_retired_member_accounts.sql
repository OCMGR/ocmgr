-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "members_retired_anchor_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "members_retired_anchor_idx" ON "members" USING btree ("workspace_id","anchor_identity_id") WHERE status = 'tombstone';--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN IF NOT EXISTS "pending_for" uuid;--> statement-breakpoint
GRANT UPDATE ("pending_for") ON "segment_memberships" TO ocmgr_app;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_memberships_pending_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_memberships_pending_idx" ON "segment_memberships" USING btree ("workspace_id","pending_for","segment_id") WHERE pending_for is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_memberships_pending_segment_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_memberships_pending_segment_idx" ON "segment_memberships" USING btree ("workspace_id","segment_id") WHERE pending_for is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_memberships_clear_version_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_memberships_clear_version_idx" ON "segment_memberships" USING btree ("workspace_id","segment_id","left_at",(("left_reason"->>'definition_version')::int) desc nulls last,"id") WHERE kind = 'filter' and left_at is not null;
