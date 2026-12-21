-- Record on each workflow and gateway_call attention item the MCP subscription
-- it reports on. Private visibility used to follow issue_occurrences to the
-- workflow dispatch, which expires after 14 days while the item stays open.
ALTER TABLE "attention_items" ADD COLUMN "subscription_id" text;--> statement-breakpoint
-- Backfill from the dispatches that still exist and, for definition-keyed
-- workflow items, from the definition named by the key. A run-keyed or
-- gateway_call item whose dispatches have all expired cannot be recovered and
-- stays visible to owners only, as it already was. Expiry keeps this small.
-- FORCE RLS applies to the migration owner: enumerate workspaces as the
-- sweeper, then update each one inside its own tenant, as 0375 does.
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
    UPDATE attention_items i SET subscription_id = s.destination_id
    FROM (
      SELECT DISTINCT ON (o.item_id) o.item_id, d.destination_id
      FROM issue_occurrences o
      JOIN workflow_dispatches d ON d.workspace_id = o.workspace_id AND d.id = o.dispatch_id
      WHERE o.workspace_id = ws
      ORDER BY o.item_id, o.episode DESC, o.created_at DESC
    ) s
    WHERE i.workspace_id = ws AND i.id = s.item_id AND i.subscription_id IS NULL
      AND i.source IN ('workflow', 'gateway_call');
    UPDATE attention_items i SET subscription_id = f.subscription_id
    FROM workflow_definitions f
    WHERE i.workspace_id = ws AND f.workspace_id = ws AND i.subscription_id IS NULL
      AND i.source = 'workflow' AND f.id::text = split_part(i.source_key, ':', 1);
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
