-- ocmgr:no-transaction
-- Existing identities predate the settlement barrier. Mark them in bounded,
-- committed batches; new arrivals after this migration starts still wait.
DO $$
DECLARE workspace_ids uuid[]; ws uuid; batch_ids uuid[]; last_id uuid;
        cutoff timestamptz := clock_timestamp();
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  COMMIT;
  FOREACH ws IN ARRAY workspace_ids LOOP
    last_id := NULL;
    LOOP
      PERFORM set_config('app.workspace_id', ws::text, true);
      SELECT array_agg(id ORDER BY id) INTO batch_ids FROM (
        SELECT id FROM identities
        WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id)
        ORDER BY id LIMIT 500
      ) batch;
      IF batch_ids IS NULL THEN COMMIT; EXIT; END IF;
      UPDATE identities SET initial_matched_at = cutoff
      WHERE workspace_id = ws AND id = ANY(batch_ids)
        AND initial_matched_at IS NULL AND created_at < cutoff;
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
