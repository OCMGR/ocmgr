-- CF-gkoccblj: 0152 granted ocmgr_sweeper SELECT on judgment_usage.workspace_id
-- beside the counters, but instanceJudgmentUsage (packages/engine/src/ops.ts)
-- sums calls and refunded filtered by provider, purpose and month and never
-- selects the workspace, and a policy's qualifier needs no column privilege.
-- The grant let the sweeper read per-workspace call counts, which 0152's own
-- comment says it was not meant to. Least privilege: take that column back.
REVOKE SELECT (workspace_id) ON judgment_usage FROM ocmgr_sweeper;
