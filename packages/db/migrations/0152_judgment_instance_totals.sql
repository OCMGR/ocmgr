-- CF-bpzaejoe: instance judgment totals for the operator (`ocmgr jobs status`,
-- stdio `get_ops_status`) in one aggregate read, instead of one tenant
-- transaction per workspace. Counters and the opt-out flag only: no judgment,
-- no pair, no payload. The table owner cannot do this in one query, since every
-- tenant table forces row-level security on its owner too.
GRANT SELECT (workspace_id, provider, purpose, month, calls, refunded) ON judgment_usage TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY judgment_usage_totals ON judgment_usage AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
-- workspace_settings already admits the sweeper (events_delivery_sweep, 0125).
GRANT SELECT (judgment_enabled) ON workspace_settings TO ocmgr_sweeper;
