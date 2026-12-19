CREATE INDEX workflow_steps_prune_idx ON workflow_steps(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON workflow_steps TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY workflow_steps_old ON workflow_steps AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_steps_expired ON workflow_steps AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_steps_expiry ON workflow_steps AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE INDEX workflow_runs_prune_idx ON workflow_runs(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON workflow_runs TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY workflow_runs_old ON workflow_runs AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_runs_expired ON workflow_runs AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_runs_expiry ON workflow_runs AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE INDEX workflow_dispatches_prune_idx ON workflow_dispatches(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON workflow_dispatches TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY workflow_dispatches_old ON workflow_dispatches AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_dispatches_expired ON workflow_dispatches AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY workflow_dispatches_expiry ON workflow_dispatches AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE INDEX community_action_evidence_prune_idx ON community_action_evidence(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON community_action_evidence TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY community_action_evidence_old ON community_action_evidence AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_action_evidence_expired ON community_action_evidence AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_action_evidence_expiry ON community_action_evidence AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE INDEX community_action_subjects_prune_idx ON community_action_subjects(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON community_action_subjects TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY community_action_subjects_old ON community_action_subjects AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_action_subjects_expired ON community_action_subjects AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_action_subjects_expiry ON community_action_subjects AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE INDEX community_actions_prune_idx ON community_actions(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON community_actions TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY community_actions_old ON community_actions AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_actions_expired ON community_actions AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE POLICY community_actions_expiry ON community_actions AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '180 days');
--> statement-breakpoint
CREATE INDEX gateway_policy_requests_prune_idx ON gateway_policy_requests(decided_at,id);
--> statement-breakpoint
GRANT SELECT (id,decided_at), DELETE ON gateway_policy_requests TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY gateway_policy_requests_old ON gateway_policy_requests AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (decided_at < now() - interval '90 days');
--> statement-breakpoint
CREATE POLICY gateway_policy_requests_expired ON gateway_policy_requests AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (decided_at < now() - interval '90 days');
--> statement-breakpoint
CREATE POLICY gateway_policy_requests_expiry ON gateway_policy_requests AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (decided_at < now() - interval '90 days');
--> statement-breakpoint
CREATE INDEX attention_notifications_prune_idx ON attention_notifications(created_at,id);
--> statement-breakpoint
GRANT SELECT (id,created_at), DELETE ON attention_notifications TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY attention_notifications_old ON attention_notifications AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY attention_notifications_expired ON attention_notifications AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE POLICY attention_notifications_expiry ON attention_notifications AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '14 days');
--> statement-breakpoint
CREATE INDEX attention_signals_prune_idx ON attention_signals(updated_at,id);
--> statement-breakpoint
GRANT SELECT (id,updated_at,state), DELETE ON attention_signals TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY attention_signals_old ON attention_signals AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (updated_at < now() - interval '90 days' AND state='recovered');
--> statement-breakpoint
CREATE POLICY attention_signals_expired ON attention_signals AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (updated_at < now() - interval '90 days' AND state='recovered');
--> statement-breakpoint
CREATE POLICY attention_signals_expiry ON attention_signals AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (updated_at < now() - interval '90 days' AND state='recovered');
--> statement-breakpoint
CREATE INDEX attention_items_prune_idx ON attention_items(closed_at,id);
--> statement-breakpoint
GRANT SELECT (id,closed_at), DELETE ON attention_items TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY attention_items_old ON attention_items AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (closed_at < now() - interval '90 days');
--> statement-breakpoint
CREATE POLICY attention_items_expired ON attention_items AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (closed_at < now() - interval '90 days');
--> statement-breakpoint
CREATE POLICY attention_items_expiry ON attention_items AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (closed_at < now() - interval '90 days');
--> statement-breakpoint
CREATE UNIQUE INDEX attention_items_workspace_ref ON attention_items(workspace_id,id);
--> statement-breakpoint
ALTER TABLE issue_occurrences ADD CONSTRAINT issue_occurrences_item_ref FOREIGN KEY(workspace_id,item_id) REFERENCES attention_items(workspace_id,id) ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE issue_occurrences VALIDATE CONSTRAINT issue_occurrences_item_ref;
--> statement-breakpoint
ALTER TABLE attention_activity ADD CONSTRAINT attention_activity_item_ref FOREIGN KEY(workspace_id,item_id) REFERENCES attention_items(workspace_id,id) ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE attention_activity VALIDATE CONSTRAINT attention_activity_item_ref;
--> statement-breakpoint
ALTER TABLE attention_followers ADD CONSTRAINT attention_followers_item_ref FOREIGN KEY(workspace_id,item_id) REFERENCES attention_items(workspace_id,id) ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE attention_followers VALIDATE CONSTRAINT attention_followers_item_ref;
--> statement-breakpoint
CREATE INDEX workflow_subject_event ON workflow_dispatches(workspace_id,event_key);
--> statement-breakpoint
GRANT SELECT(id,event_key,workspace_id),DELETE ON workflow_dispatches TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT(id,dispatch_id),DELETE ON workflow_runs TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT(run_id),DELETE ON workflow_steps TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT(item_id,dispatch_id,state),DELETE ON issue_occurrences TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT(id,impact,version), UPDATE(impact,closed_at,state,version),DELETE ON attention_items TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT(item_id), UPDATE(comment) ON attention_activity TO ocmgr_redactor;
--> statement-breakpoint
-- Only the redaction transaction runs this path. Lock the dispatch before
-- removing its children, so a delayed reporter cannot resurrect the history.
CREATE FUNCTION public.erase_workflow_history() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE d uuid; affected record;
BEGIN
 IF current_user <> 'ocmgr_redactor' THEN RETURN NULL; END IF;
 FOR d IN DELETE FROM workflow_dispatches WHERE workspace_id=OLD.workspace_id AND event_key=OLD.id::text RETURNING id LOOP
   DELETE FROM workflow_steps WHERE run_id IN (SELECT id FROM workflow_runs WHERE dispatch_id=d);
   DELETE FROM workflow_runs WHERE dispatch_id=d;
   FOR affected IN SELECT id FROM attention_items WHERE id IN (SELECT item_id FROM issue_occurrences WHERE dispatch_id=d) ORDER BY id FOR UPDATE LOOP
     DELETE FROM issue_occurrences WHERE item_id=affected.id AND dispatch_id=d;
     UPDATE attention_activity SET comment=NULL WHERE item_id=affected.id;
     IF NOT EXISTS (SELECT 1 FROM issue_occurrences WHERE item_id=affected.id) THEN
       DELETE FROM attention_items WHERE id=affected.id;
     ELSE
       UPDATE attention_items SET impact=(SELECT count(*) FROM issue_occurrences WHERE item_id=affected.id AND state='open'),version=version+1 WHERE id=affected.id;
       UPDATE attention_items SET state='resolved',closed_at=now() WHERE id=affected.id AND impact=0;
     END IF;
   END LOOP;
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.erase_workflow_history() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.erase_workflow_history() TO ocmgr_redactor;
--> statement-breakpoint
CREATE TRIGGER redact_workflow AFTER UPDATE OF redacted_at ON outbound_events FOR EACH ROW WHEN (OLD.redacted_at IS NULL AND NEW.redacted_at IS NOT NULL) EXECUTE FUNCTION public.erase_workflow_history();
--> statement-breakpoint
CREATE TRIGGER erase_member_workflow AFTER DELETE ON agent_member_sends FOR EACH ROW EXECUTE FUNCTION public.erase_workflow_history();
