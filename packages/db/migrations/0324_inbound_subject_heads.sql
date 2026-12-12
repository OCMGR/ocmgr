-- ocmgr:no-transaction
-- ocmgr:pgboss-job-index
-- Seek distinct subjects before testing runnable receipts, so an active subject's
-- backlog never becomes a linear scan during inbound slot selection.
-- Keep name only in the predicate: PostgreSQL removes its implied equality,
-- leaving a leading name key unbounded and preventing a workspace/subject seek.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ocmgr_inbound_subject_heads_idx
  ON pgboss.job ((coalesce(data->>'workspaceId', '')), (coalesce(group_id, '')), start_after, id)
  WHERE state < 'active' AND NOT blocked AND name IN ('ingest.inbound');
