-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_expiry_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_replayed_from_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_expiry_idx" ON "inbound_events" USING btree ("received_at","id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_replayed_from_idx" ON "inbound_events" USING btree ("workspace_id","replayed_from") WHERE replayed_from is not null;
