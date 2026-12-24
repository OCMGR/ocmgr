-- Until now erasure reached a note only through a workflow dispatch of the
-- member that still existed. Dispatches expire after 14 days, and most items
-- have none. Clear what earlier erasures left, permanently: every note written
-- up to one hour after the workspace's latest erasure. An erasure is dated by
-- the application's clock before it waits for its locks, and a note by the
-- database's, so the hour covers the wait and any clock difference, and leans
-- towards clearing. Later notes stay, and so does every note in a workspace
-- with no erasure.
-- Separate from 0385, so its lock on audit_events is not held while this runs.
-- FORCE RLS applies to the migration owner: enumerate workspaces as the
-- sweeper, then repair each one inside its own tenant, as 0377 does.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  RESET ROLE;
  FOREACH ws IN ARRAY tenants LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE attention_activity SET comment = NULL
    WHERE workspace_id = ws AND comment IS NOT NULL AND created_at <= (
      SELECT max(created_at) + interval '1 hour' FROM audit_events
      WHERE workspace_id = ws AND action = 'member.redacted'
    );
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
