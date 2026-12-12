-- ocmgr:no-transaction
-- ocmgr:pgboss-job-index
-- Expiry and heartbeat both inspect active jobs across all queue policies.
-- One small index serves both: per-row timeout expressions remain filters.
-- Do not key on state: the predicate already pins it. No heartbeat timestamp
-- key means heartbeats need not maintain another index entry.
-- The runner builds on every physical leaf (including dedicated queues),
-- never the partitioned parent, and reapplies after pg-boss creates/upgrades it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS ocmgr_job_active_idx
  ON pgboss.job (name)
  WHERE state = 'active';
