-- ocmgr:no-transaction
-- The expand migration installs the trigger first, so old and new writers
-- already assign groups. Historical rows are filled in committed batches.
DROP INDEX CONCURRENTLY IF EXISTS "ingest_runs_history_group_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "ingest_runs_history_group_idx" ON "ingest_runs" USING btree ("workspace_id","connection_id","history_group_id");
--> statement-breakpoint
-- Legacy queued pages have no provable continuation relation; keep them
-- separate. Only webhook days can be reconstructed without guessing.
DO $$
DECLARE workspace_ids uuid[]; ws uuid; batch_ids uuid[]; last_id uuid;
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
        SELECT id FROM ingest_runs
        WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id)
        ORDER BY id LIMIT 1000
      ) batch;
      IF batch_ids IS NULL THEN COMMIT; EXIT; END IF;
      INSERT INTO ingest_run_groups (id, workspace_id, connection_id, group_key, kind, started_at)
      SELECT (array_agg(id ORDER BY started_at, id))[1], workspace_id, connection_id,
        CASE WHEN kind = 'webhook' THEN 'webhook:' || to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
          ELSE 'run:' || id::text END,
        kind, min(started_at)
      FROM ingest_runs WHERE workspace_id = ws AND id = ANY(batch_ids) AND history_group_id IS NULL
      GROUP BY workspace_id, connection_id, kind,
        CASE WHEN kind = 'webhook' THEN 'webhook:' || to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
          ELSE 'run:' || id::text END
      ON CONFLICT (workspace_id, connection_id, group_key) DO UPDATE
        SET started_at = least(ingest_run_groups.started_at, EXCLUDED.started_at);
      UPDATE ingest_runs r SET history_group_id = g.id
      FROM ingest_run_groups g
      WHERE r.workspace_id = ws AND r.id = ANY(batch_ids) AND r.history_group_id IS NULL
        AND g.workspace_id = r.workspace_id AND g.connection_id = r.connection_id
        AND g.group_key = CASE WHEN r.kind = 'webhook'
          THEN 'webhook:' || to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
          ELSE 'run:' || r.id::text END;
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
