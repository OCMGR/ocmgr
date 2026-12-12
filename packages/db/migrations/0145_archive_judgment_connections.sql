-- Retain the historical rows and ciphertext. `disconnected` is the existing
-- terminal connection status; there is no archived/disabled enum value.
-- The table owner temporarily lifts FORCE only to enumerate workspace ids;
-- connection writes still execute under each tenant's RLS policy.
DO $$
DECLARE
  ws uuid;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  FOR ws IN SELECT id FROM workspaces LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE connections SET status = 'disconnected', updated_at = now()
      WHERE config->>'connector' = 'judgment';
  END LOOP;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
