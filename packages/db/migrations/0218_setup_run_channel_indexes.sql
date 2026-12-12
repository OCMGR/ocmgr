-- ocmgr:no-transaction
-- Setup reads import and webhook summaries independently through connection-
-- scoped ordered probes. Keep other run kinds out of those probes entirely.
-- Keep ingestion writable and safely retry interrupted index builds.
DROP INDEX CONCURRENTLY IF EXISTS "ingest_runs_latest_import_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "ingest_runs_latest_import_idx" ON "ingest_runs" USING btree ("connection_id","workspace_id","started_at") WHERE kind in ('backfill', 'import');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "ingest_runs_latest_webhook_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "ingest_runs_latest_webhook_idx" ON "ingest_runs" USING btree ("connection_id","workspace_id","started_at") WHERE kind = 'webhook';
