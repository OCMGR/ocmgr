-- ocmgr:no-transaction
-- The rest of the membership history an erasure reads back through
-- (CF-rxtjtlpb): every split and cache rebuild, each of which records which
-- accounts it moved where. Built concurrently because audit_events is
-- member-scale; drop on retry removes an invalid index left by an interrupted
-- build.
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_membership_change_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_membership_change_idx" ON "audit_events" USING btree ("workspace_id") WHERE action in ('member.split', 'identity.split', 'cache.rebuilt');
