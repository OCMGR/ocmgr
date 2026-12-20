-- A hand send is the only link from a workflow dispatch keyed on it to the
-- member it was about: erasure deletes the member's sends, and 0363's trigger
-- removes the workflow history named by each one. Sends expired after seven
-- days and that history after fourteen, so an erasure in between left the
-- history behind. The sweeper now keeps a send while a dispatch names it; the
-- dispatch's own fourteen days bound the hold. The sweeper can read these
-- two columns alongside id and created_at (0363) on every dispatch.
GRANT SELECT (workspace_id, event_key) ON workflow_dispatches TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY workflow_dispatches_send_hold ON workflow_dispatches AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
ALTER POLICY agent_member_sends_retention_bound ON agent_member_sends USING (
  created_at < now() - interval '7 days'
  AND NOT EXISTS (
    SELECT 1 FROM workflow_dispatches w
    WHERE w.workspace_id = agent_member_sends.workspace_id AND w.event_key = agent_member_sends.id::text
  )
);
