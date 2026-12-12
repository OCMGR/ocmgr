-- ocmgr:no-transaction
-- Build eligible-work indexes before retiring the broader inbound index.
-- A cancelled concurrent build can leave an invalid index: remove it on retry.
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_ready_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_ready_idx" ON "inbound_events" USING btree ("received_at","id","workspace_id","next_attempt_at") WHERE dispatched_at is null and status in ('received', 'processed');
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_ready_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_ready_idx" ON "outbound_events" USING btree ("created_at","id","workspace_id") WHERE published_at is null and unpublished_at is null and publish_stopped_at is null
        and publish_job_id is null and attempts = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_recovery_idx";
