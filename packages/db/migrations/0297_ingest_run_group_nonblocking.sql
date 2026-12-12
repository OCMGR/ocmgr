-- Expand-safe replacement: existing groups need no row write in the common case.
-- Invoker rights and the tenant boundary are unchanged.
CREATE OR REPLACE FUNCTION assign_ingest_run_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  key text;
  group_id uuid;
  group_started_at timestamptz;
BEGIN
  key := CASE WHEN NEW.kind = 'webhook'
    THEN 'webhook:' || to_char(NEW.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
    WHEN NEW.walk_id IS NOT NULL THEN NEW.kind::text || ':walk:' || NEW.walk_id::text
    ELSE 'run:' || NEW.id::text END;
  SELECT id, started_at INTO group_id, group_started_at
    FROM ingest_run_groups
    WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.connection_id
      AND group_key = key;
  IF NOT FOUND THEN
    INSERT INTO ingest_run_groups (id, workspace_id, connection_id, group_key, kind, started_at)
    VALUES (NEW.id, NEW.workspace_id, NEW.connection_id, key, NEW.kind, NEW.started_at)
    ON CONFLICT (workspace_id, connection_id, group_key) DO NOTHING
    RETURNING id, started_at INTO group_id, group_started_at;
    IF NOT FOUND THEN
      -- READ COMMITTED: the conflicting inserter has committed by now. This
      -- new statement sees it even when the initial SELECT could not.
      SELECT id, started_at INTO group_id, group_started_at
        FROM ingest_run_groups
        WHERE workspace_id = NEW.workspace_id AND connection_id = NEW.connection_id
          AND group_key = key;
    END IF;
  END IF;
  IF NEW.started_at < group_started_at THEN
    UPDATE ingest_run_groups SET started_at = NEW.started_at
      WHERE id = group_id AND started_at > NEW.started_at;
  END IF;
  NEW.history_group_id := group_id;
  RETURN NEW;
END $$;
