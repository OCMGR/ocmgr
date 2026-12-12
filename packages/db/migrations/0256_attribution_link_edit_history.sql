-- ocmgr:no-transaction
-- Retry an interrupted concurrent build before the resolver reads link edit history.
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_tracked_link_updated_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_tracked_link_updated_idx" ON "audit_events" USING btree ("workspace_id","created_at") WHERE action = 'tracked_link.updated';
