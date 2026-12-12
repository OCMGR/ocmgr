-- ocmgr:no-transaction
-- Restore FORCE before the first commit; only the owner enumerates workspaces.
-- Each 500-member backfill batch commits independently and is safe to replay.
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
      PERFORM lock_workspace(ws);
      SELECT array_agg(id ORDER BY id) INTO batch_ids FROM (
        SELECT id FROM members WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id) ORDER BY id LIMIT 500
      ) batch;
      IF batch_ids IS NULL THEN COMMIT; EXIT; END IF;
      PERFORM id FROM members WHERE workspace_id = ws AND id = ANY(batch_ids) ORDER BY id FOR UPDATE;
      WITH changed AS (
        SELECT m.id, max(i.last_seen) AS last_seen FROM members m
        LEFT JOIN identities i ON i.workspace_id = m.workspace_id AND i.member_id = m.id
        WHERE m.workspace_id = ws AND m.id = ANY(batch_ids) GROUP BY m.id
      )
      UPDATE members m SET last_seen = c.last_seen FROM changed c
      WHERE m.workspace_id = ws AND m.id = c.id AND m.last_seen IS DISTINCT FROM c.last_seen;
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "members_active_last_seen_page_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "members_active_last_seen_page_idx" ON "members" USING btree ("workspace_id","last_seen" desc nulls last,"id") WHERE status = 'active';
