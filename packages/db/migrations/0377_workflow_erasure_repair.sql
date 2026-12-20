-- Erase the workflow history that erasures before 0375 left behind.
--
-- Until 0375, erasure missed three kinds of dispatch (with their runs, steps and
-- attention occurrences):
-- 1. A Common Room compatibility delivery, keyed <event id>.commonroom, of an
--    event that was redacted.
-- 2. A webhook dispatch reserved after its event was redacted, by a late
--    receipt or the attempt scan.
-- 3. A hand send to a Claude routine (routine_deliveries, keyed member_<uuid>)
--    for a member who was later erased. Erasure keeps routine delivery rows and
--    records itself as a member.redacted audit event, so both are still here.
--    Only sends that name the erased member directly are found; a send to a
--    member later merged into the erased one is not.
-- Workflow dispatches expire after 14 days, so this is small and runs once.
-- FORCE RLS applies to the migration owner: enumerate workspaces as the
-- sweeper, then repair each one inside its own tenant, as 0375 does. The loop
-- body is erase_workflow_dispatches' (0375); runs and steps go by cascade.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
  d uuid;
  affected record;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  RESET ROLE;
  FOREACH ws IN ARRAY tenants LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    FOR d IN DELETE FROM workflow_dispatches w WHERE w.workspace_id = ws AND (
      EXISTS (
        SELECT 1 FROM outbound_events e
        WHERE e.workspace_id = w.workspace_id AND e.redacted_at IS NOT NULL
          AND w.event_key IN (e.id::text, e.id::text || '.commonroom')
      )
      OR EXISTS (
        SELECT 1 FROM routine_deliveries r
        JOIN audit_events a ON a.workspace_id = r.workspace_id
          AND a.action = 'member.redacted' AND a.subjects->>'memberId' = r.member_id::text
        WHERE r.workspace_id = w.workspace_id AND r.event_id = w.event_key
      )
    ) RETURNING w.id LOOP
      FOR affected IN SELECT id FROM attention_items WHERE id IN (SELECT item_id FROM issue_occurrences WHERE dispatch_id = d) ORDER BY id FOR UPDATE LOOP
        DELETE FROM issue_occurrences WHERE item_id = affected.id AND dispatch_id = d;
        UPDATE attention_activity SET comment = NULL WHERE item_id = affected.id;
        IF NOT EXISTS (SELECT 1 FROM issue_occurrences WHERE item_id = affected.id) THEN
          DELETE FROM attention_items WHERE id = affected.id;
        ELSE
          UPDATE attention_items SET impact = (SELECT count(*) FROM issue_occurrences WHERE item_id = affected.id AND state = 'open'), version = version + 1 WHERE id = affected.id;
          UPDATE attention_items SET state = 'resolved', closed_at = now() WHERE id = affected.id AND impact = 0;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
