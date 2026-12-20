-- Three ways workflow history escaped erasure (0363).
--
-- 1. Runs and steps kept their own fourteen days, so a run started on day 12
--    outlived its dispatch by twelve days. Erasure finds a run only through its
--    dispatch. Runs and steps now go with their dispatch, by cascade, which also
--    covers the sweeper's dispatch expiry.
-- 2. A Common Room compatibility delivery is keyed <event id>.commonroom, which
--    the outbound-redaction trigger did not match.
-- 3. A hand send to a Claude routine is keyed member_<uuid> on a
--    routine_deliveries row; nothing reached its workflow history. The redactor
--    now reads those rows' keys and erases through the same function.
-- FORCE RLS applies to the migration owner. Enumerate workspaces as the
-- sweeper, then remove orphans as the owner within each tenant.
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
    DELETE FROM workflow_steps s WHERE s.workspace_id = ws AND NOT EXISTS (
      SELECT 1 FROM workflow_runs r JOIN workflow_dispatches d
        ON d.workspace_id = r.workspace_id AND d.id = r.dispatch_id
      WHERE r.workspace_id = s.workspace_id AND r.id = s.run_id
    );
    DELETE FROM workflow_runs r WHERE r.workspace_id = ws AND NOT EXISTS (
      SELECT 1 FROM workflow_dispatches d WHERE d.workspace_id = r.workspace_id AND d.id = r.dispatch_id
    );
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_dispatch_ref" FOREIGN KEY ("workspace_id","dispatch_id") REFERENCES "public"."workflow_dispatches"("workspace_id","id") ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_run_ref" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."workflow_runs"("workspace_id","id") ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
-- The cascade removes runs and steps. Keep 0363's attention cleanup.
-- Only the redaction transaction runs it: lock each
-- affected attention item before removing its occurrences, so a delayed
-- reporter cannot resurrect the history.
CREATE FUNCTION public.erase_workflow_dispatches(ws uuid, keys text[]) RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE d uuid; affected record;
BEGIN
 IF current_user <> 'ocmgr_redactor' OR keys IS NULL OR cardinality(keys) = 0 THEN RETURN; END IF;
 FOR d IN DELETE FROM workflow_dispatches WHERE workspace_id=ws AND event_key=ANY(keys) RETURNING id LOOP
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
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.erase_workflow_dispatches(uuid, text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.erase_workflow_dispatches(uuid, text[]) TO ocmgr_redactor;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.erase_workflow_history() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user <> 'ocmgr_redactor' THEN RETURN NULL; END IF;
 PERFORM public.erase_workflow_dispatches(OLD.workspace_id, ARRAY[OLD.id::text, OLD.id::text || '.commonroom']);
 RETURN NULL;
END $$;
--> statement-breakpoint
GRANT SELECT (event_id, member_id, created_at) ON routine_deliveries TO ocmgr_redactor;
