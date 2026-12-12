-- ocmgr:no-transaction
-- CF-dvsekpue: `lastCompletedIngestAt` reads a connection's two latest
-- completed, succeeded ingests on every null-cursor run, and planned a filter
-- over all of the connection's runs plus a sort. A partial index holds just
-- those rows in that order. Built CONCURRENTLY so ingest keeps writing runs;
-- a cancelled build leaves an invalid index, so a retry drops it first.
DROP INDEX CONCURRENTLY IF EXISTS "ingest_runs_completed_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "ingest_runs_completed_idx" ON "ingest_runs" USING btree ("workspace_id","connection_id","started_at") WHERE completed_ingest and status = 'succeeded';
