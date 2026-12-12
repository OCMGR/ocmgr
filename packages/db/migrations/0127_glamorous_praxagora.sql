-- ocmgr:no-transaction
-- The erasure's label-snapshot lookup (CF-wixauekr). Built concurrently because
-- audit_events is member-scale; drop on retry removes an invalid index left by
-- an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_label_snapshot_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_label_snapshot_idx" ON "audit_events" USING btree ("workspace_id","action") WHERE action in ('segment.member_status_changed', 'member.labels_adopted', 'member.labels_not_carried');
