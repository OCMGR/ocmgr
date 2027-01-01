-- Feedback about Datum is kept for one year, as the hosted privacy notice says.
-- The rows stay insert-only for everybody: nobody can change one, and only the
-- sweeper can delete one, once it is a year old. It reads the id and the date.
DROP TRIGGER agent_feedback_immutable ON agent_feedback;
--> statement-breakpoint
CREATE TRIGGER agent_feedback_no_update BEFORE UPDATE ON agent_feedback
  FOR EACH ROW EXECUTE FUNCTION history_immutable();
--> statement-breakpoint
CREATE TRIGGER agent_feedback_no_delete BEFORE DELETE ON agent_feedback
  FOR EACH ROW WHEN (current_user <> 'ocmgr_sweeper' OR OLD.created_at >= now() - interval '1 year')
  EXECUTE FUNCTION history_immutable();
--> statement-breakpoint
GRANT SELECT (id, created_at), DELETE ON agent_feedback TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY agent_feedback_retention ON agent_feedback TO ocmgr_sweeper
  USING (created_at < now() - interval '1 year');
--> statement-breakpoint
-- Both are ANDed with tenant_isolation too, which alone would admit a recent row when
-- app.workspace_id is set.
CREATE POLICY agent_feedback_retention_read_bound ON agent_feedback AS RESTRICTIVE
  FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '1 year');
--> statement-breakpoint
CREATE POLICY agent_feedback_retention_delete_bound ON agent_feedback AS RESTRICTIVE
  FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '1 year');
