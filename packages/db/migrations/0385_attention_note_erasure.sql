-- A note on a Needs attention item is free text with no link to a member, so
-- erasure cannot tell which notes name the person. It clears every note in the
-- workspace, and needs to read the column to skip rows without one.
GRANT SELECT (comment) ON attention_activity TO ocmgr_redactor;
--> statement-breakpoint
-- Until now erasure reached a note only through a workflow dispatch of the
-- member that still existed. Dispatches expire after 14 days, and most items
-- have none. Clear what earlier erasures left. Notes written since a
-- workspace's last erasure stay.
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
      SELECT max(created_at) FROM audit_events
      WHERE workspace_id = ws AND action = 'member.redacted'
    );
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
