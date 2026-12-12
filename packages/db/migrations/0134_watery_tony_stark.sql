-- ocmgr:no-transaction
-- The erasure's merge-history lookup (CF-nsqkfjva): which tombstones died
-- holding the erased person's accounts. Built concurrently because
-- audit_events is member-scale; drop on retry removes an invalid index left by
-- an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_member_merged_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_member_merged_idx" ON "audit_events" USING btree ("workspace_id") WHERE action = 'member.merged';
