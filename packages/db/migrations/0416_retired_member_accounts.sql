-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "members_retired_anchor_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "members_retired_anchor_idx" ON "members" USING btree ("workspace_id","anchor_identity_id") WHERE status = 'tombstone';
