-- ocmgr:no-transaction
-- Drop on retry also removes an invalid index left by an interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "activity_tags_workspace_tag_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_segment_status_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "activity_tags_workspace_tag_idx" ON "activity_tags" USING btree ("workspace_id","tag_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_segment_status_idx" ON "audit_events" USING btree ("workspace_id",("subjects"->>'segmentId'),"created_at" DESC NULLS LAST) WHERE "audit_events"."action" = 'segment.member_status_changed';
