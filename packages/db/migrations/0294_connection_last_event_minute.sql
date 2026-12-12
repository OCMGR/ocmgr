-- Advance connections.last_event_at at most once a minute. The trigger runs
-- inside every ingest commit, so a live source moved it on nearly every
-- delivery, and that row lock is held until the commit ends. Every webhook
-- receipt for the connection reads the row FOR SHARE and waited for it: at 50
-- deliveries a second the receipts' p95 passed a second and the ingress
-- concurrency cap refused a third of them (load test, 2026-11-29). An UPDATE
-- whose condition is false locks nothing, so between advances the commit no
-- longer touches the row. Health reads it against hours, not seconds.
CREATE OR REPLACE FUNCTION update_connection_last_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE latest record;
BEGIN
  -- A bulk insert may cover several connections. Lock them in a stable order,
  -- once per connection rather than once per activity. ON CONFLICT DO NOTHING
  -- contributes no transition rows and cannot advance this timestamp.
  FOR latest IN
    SELECT workspace_id, connection_id, least(max(occurred_at), now()) AS occurred_at
    FROM inserted_activity_events
    GROUP BY workspace_id, connection_id ORDER BY workspace_id, connection_id
  LOOP
    UPDATE public.connections c SET last_event_at = latest.occurred_at
    WHERE c.workspace_id = latest.workspace_id AND c.id = latest.connection_id
      AND (c.last_event_at IS NULL OR c.last_event_at < latest.occurred_at - interval '1 minute');
  END LOOP;
  RETURN NULL;
END $$;
