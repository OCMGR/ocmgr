-- ocmgr:no-transaction
-- Retain the old recovery index for older replicas during rolling upgrades.
-- A cancelled concurrent build can leave an invalid index: remove it on retry.
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_eligible_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_eligible_idx" ON "inbound_events" USING btree (coalesce("next_attempt_at", "received_at"),"received_at","id","workspace_id") WHERE dispatched_at is null and status in ('received', 'processed');
