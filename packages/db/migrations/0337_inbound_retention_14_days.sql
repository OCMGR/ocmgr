-- ADR 0057: inbound transport rows (receipt, headers, raw body) are kept 14
-- days, not 30. Two weekends is enough to notice a failed delivery and replay
-- it, and the raw bodies are the largest per-row cost on a cell. The sweeper's
-- age bound lives in these two policies, so the database refuses a younger
-- delete whatever the application asks for.
DROP POLICY inbound_retention ON inbound_events;
--> statement-breakpoint
CREATE POLICY inbound_retention ON inbound_events FOR DELETE TO ocmgr_sweeper USING (received_at < now() - interval '14 days');
--> statement-breakpoint
DROP POLICY inbound_retention_bound ON inbound_events;
--> statement-breakpoint
-- ANDed with every permissive policy, even if a caller has set a tenant GUC.
CREATE POLICY inbound_retention_bound ON inbound_events AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (received_at < now() - interval '14 days');
