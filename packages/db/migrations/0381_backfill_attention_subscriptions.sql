-- ocmgr:no-transaction
-- Release the expand migration's table locks before scanning retained items.
-- Closed issues can still be viewed and reopened. Requests use run IDs and
-- gateway keys are hashes, so only workflow issues have a definition fallback.
-- Missing evidence leaves the item owner-only. New occurrences already bind
-- the item, and retries skip any binding that has been made in the meantime.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
  batch_ids uuid[];
  last_id uuid;
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  COMMIT;
  FOREACH ws IN ARRAY tenants LOOP
    last_id := NULL;
    LOOP
      -- Both role and workspace settings are local to their transaction.
      PERFORM set_config('app.workspace_id', ws::text, true);
      batch_ids := ARRAY(
        SELECT id FROM attention_items
        WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id)
          AND subscription_id IS NULL AND principal <> 'workspace'
          AND source IN ('workflow', 'gateway_call')
        ORDER BY id LIMIT 1000
      );
      IF cardinality(batch_ids) = 0 THEN COMMIT; EXIT; END IF;
      WITH bindings AS MATERIALIZED (
        SELECT i.id, i.episode, coalesce((
          SELECT d.destination_id FROM issue_occurrences o
          JOIN workflow_dispatches d ON d.workspace_id = o.workspace_id AND d.id = o.dispatch_id
          WHERE o.workspace_id = ws AND o.item_id = i.id AND o.episode = i.episode
          LIMIT 1
        ), f.subscription_id) AS destination
        FROM attention_items i
        LEFT JOIN workflow_definitions f ON f.workspace_id = ws
          AND i.source = 'workflow' AND i.kind = 'issue'
          AND f.principal = i.principal AND f.client_id = i.client_id
          AND f.id = CASE WHEN pg_input_is_valid(split_part(i.source_key, ':', 1), 'uuid')
            THEN split_part(i.source_key, ':', 1)::uuid END
        WHERE i.workspace_id = ws AND i.id = ANY(batch_ids)
      )
      UPDATE attention_items i SET subscription_id = b.destination
      FROM bindings b
      WHERE i.workspace_id = ws AND i.id = b.id AND i.episode = b.episode
        AND i.subscription_id IS NULL AND starts_with(b.destination, 'sub_');
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END;
$$;
