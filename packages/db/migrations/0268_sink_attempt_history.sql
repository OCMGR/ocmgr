-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "audit_events_sink_attempt_history_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "audit_events_sink_attempt_history_idx" ON "audit_events" USING btree ("workspace_id") WHERE action in ('sink.delivery_requeued', 'sink.delivery_interrupted');
