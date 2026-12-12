-- ocmgr:no-transaction
-- ocmgr:pgboss-job-index
-- Admission seeks one eligible head per workspace without walking an import's
-- receipts. Worker startup reapplies this template after pg-boss creates or
-- replaces physical job tables; existing queue policies stay unchanged.
-- Keep name only in the predicate: PostgreSQL removes its implied equality,
-- leaving a leading name key unbounded and preventing a workspace boundary seek.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ocmgr_inbound_workspace_ready_idx
  ON pgboss.job ((data->>'workspaceId'), start_after, id)
  WHERE state < 'active' AND NOT blocked AND name IN ('ingest.inbound');
