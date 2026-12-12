-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_connection_updated_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_connection_updated_idx" ON "audit_events" USING btree ("workspace_id","created_at") WHERE action = 'connection.updated';
