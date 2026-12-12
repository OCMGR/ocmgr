-- ocmgr:no-transaction
-- A source's occurred_at is its own claim. One in the future must not count as
-- a recent event: it would pin last_event_at past every later event and a dead
-- source would read healthy. Clamp first, so old and new writers converge while
-- the repair below runs.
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
      AND (c.last_event_at IS NULL OR c.last_event_at < latest.occurred_at);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Repair only what is already pinned, a connection at a time: its latest event
-- that has happened, or none. Read history before taking the connection's row
-- lock; the trigger cannot advance a pinned row, so nothing is lost in between.
DO $$
DECLARE workspace_ids uuid[]; ws uuid; pinned uuid[]; connection uuid; latest timestamptz;
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  COMMIT;
  FOREACH ws IN ARRAY workspace_ids LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO pinned FROM connections
    WHERE workspace_id = ws AND last_event_at > now();
    COMMIT;
    FOREACH connection IN ARRAY pinned LOOP
      PERFORM set_config('app.workspace_id', ws::text, true);
      SELECT max(occurred_at) INTO latest FROM activity_events
      WHERE workspace_id = ws AND connection_id = connection AND occurred_at <= now();
      UPDATE connections SET last_event_at = latest
      WHERE workspace_id = ws AND id = connection AND last_event_at > now();
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
