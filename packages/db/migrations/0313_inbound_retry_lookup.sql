-- ocmgr:no-transaction
-- ocmgr:pgboss-job-index
-- The runner expands this template onto physical job tables, never the
-- partitioned parent (Postgres cannot build its index concurrently). A fresh
-- install has no pg-boss schema yet; worker startup reapplies these templates
-- after pg-boss creates its tables, also repairing a rebuilt/repartitioned job.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ocmgr_inbound_retry_idx
  ON pgboss.job (name, (data->>'id'))
  WHERE state = 'retry' AND name IN ('ingest.inbound', 'piece.inbound');
