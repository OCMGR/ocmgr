ALTER TABLE "piece_states" ADD COLUMN "release_budget_holds" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "piece_states_budget_release_idx" ON "piece_states" USING btree ("next_poll_at") WHERE release_budget_holds;
--> statement-breakpoint
GRANT SELECT (release_budget_holds) ON piece_states TO ocmgr_sweeper;
--> statement-breakpoint
-- Carry forward any pending releases recorded in the native state by earlier
-- builds. Enumerate workspaces as owner; read and update source data within RLS.
DO $$
DECLARE
  ws uuid;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  FOR ws IN SELECT id FROM workspaces LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE piece_states s SET release_budget_holds = true, config = s.config - 'releaseBudgetHolds'
    FROM connections c
    WHERE s.workspace_id = ws AND c.workspace_id = s.workspace_id AND c.id = s.connection_id
      AND c.config->>'connector' = 'circle' AND s.config @> '{"releaseBudgetHolds":true}';
  END LOOP;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
