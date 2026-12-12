-- ocmgr:no-transaction
-- A cancelled concurrent build can leave an invalid index. Rebuild it on retry.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_publish_owner_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_publish_owner_idx" ON "outbound_events" USING btree ("workspace_id","publish_job_id","id") WHERE publish_job_id is not null and published_at is null
        and unpublished_at is null and publish_stopped_at is null;
