-- ocmgr:no-transaction
-- Install the invariant before repairing history, so old and new writers both
-- maintain the occurrence timestamp throughout a rolling release.
CREATE OR REPLACE FUNCTION update_connection_last_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE latest record;
BEGIN
  -- A bulk insert may cover several connections. Lock them in a stable order,
  -- once per connection rather than once per activity. ON CONFLICT DO NOTHING
  -- contributes no transition rows and cannot advance this timestamp.
  FOR latest IN
    SELECT workspace_id, connection_id, max(occurred_at) AS occurred_at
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
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.activity_events'::regclass
      AND tgname = 'activity_events_connection_last_event') THEN
    CREATE TRIGGER activity_events_connection_last_event
    AFTER INSERT ON activity_events
    REFERENCING NEW TABLE AS inserted_activity_events
    FOR EACH STATEMENT EXECUTE FUNCTION update_connection_last_event();
  END IF;
END $$;
--> statement-breakpoint
-- Restore FORCE before the first commit. Repair at most 100 connections per
-- transaction, using each tenant's existing connection-keyed activity index.
-- GREATEST preserves a newer timestamp written concurrently by the trigger.
DO $$
DECLARE workspace_ids uuid[]; ws uuid; batch_ids uuid[]; last_id uuid;
  latest_events jsonb; latest record;
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  COMMIT;
  FOREACH ws IN ARRAY workspace_ids LOOP
    last_id := NULL;
    LOOP
      PERFORM set_config('app.workspace_id', ws::text, true);
      SELECT array_agg(id ORDER BY id) INTO batch_ids FROM (
        SELECT id FROM connections
        WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id)
        ORDER BY id LIMIT 100
      ) batch;
      IF batch_ids IS NULL THEN COMMIT; EXIT; END IF;
      -- Materialize history before taking any connection row lock. Large
      -- histories must not stall live ingestion while the aggregate is read.
      SELECT coalesce(jsonb_agg(to_jsonb(event_maxima)), '[]'::jsonb) INTO latest_events FROM (
        SELECT connection_id, max(occurred_at) AS occurred_at
        FROM activity_events WHERE workspace_id = ws AND connection_id = ANY(batch_ids)
        GROUP BY connection_id
      ) event_maxima;
      -- Only the short writes hold row locks; use the trigger's stable order.
      FOR latest IN SELECT * FROM jsonb_to_recordset(latest_events)
        AS r(connection_id uuid, occurred_at timestamptz) ORDER BY connection_id
      LOOP
        UPDATE connections c SET last_event_at = greatest(c.last_event_at, latest.occurred_at)
        WHERE c.workspace_id = ws AND c.id = latest.connection_id
          AND (c.last_event_at IS NULL OR c.last_event_at < latest.occurred_at);
      END LOOP;
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
