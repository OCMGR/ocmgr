-- Tenant planning decides supersession and the settled event/backfill boundary.
-- The sweeper rechecks delivery identity/state; it cannot read sent fields,
-- errors, analytics payloads, connection configuration or audit subjects.
GRANT SELECT (xmin) ON sinks TO ocmgr_sweeper;
GRANT SELECT (xmin, id, workspace_id, sink_id, subject_kind, member_id, organisation_id,
  activity_id, sequence, far_id, action, status, deletion, idempotency_key,
  leased_until, updated_at) ON sink_deliveries TO ocmgr_sweeper;
--> statement-breakpoint
GRANT DELETE ON sink_deliveries TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY sink_delivery_retention_read ON sink_deliveries
  FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
CREATE POLICY sink_delivery_retention_delete ON sink_deliveries
  FOR DELETE TO ocmgr_sweeper USING (updated_at < now() - interval '90 days');
--> statement-breakpoint
-- ANDed even with tenant_isolation when app.workspace_id has been set. No
-- pending delivery, erasure trail, live deletion or permanent retry key may go.
CREATE POLICY sink_delivery_retention_bound ON sink_deliveries AS RESTRICTIVE
  FOR DELETE TO ocmgr_sweeper USING (
    updated_at < now() - interval '90 days'
    AND action = 'upsert' AND status IN ('sent', 'skipped', 'failed')
    AND (deletion IS NULL OR deletion->>'state' = 'closed')
    AND idempotency_key IS NULL AND leased_until IS NULL
  );
