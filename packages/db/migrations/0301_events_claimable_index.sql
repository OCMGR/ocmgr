-- ocmgr:no-transaction
-- What automatic publishing may claim, a workspace's oldest first (ADR 0017's
-- 2026-12-03 amendment). Built without blocking writes to the event log.
-- A cancelled concurrent build can leave an invalid index: remove it on retry.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_claimable_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_claimable_idx" ON "outbound_events" USING btree ("workspace_id","created_at","id") WHERE published_at is null and unpublished_at is null and publish_stopped_at is null
        and publish_job_id is null and attempts < 9
        and (attempts = 0 or publish_claimed_at is not null);
