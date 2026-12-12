-- ocmgr:no-transaction
-- Expand without a table rewrite. The trigger derives the key for old and new
-- writers and clears it in the same row update as payload erasure. Replay-safe.
ALTER TABLE "outbound_events" ADD COLUMN IF NOT EXISTS "creation_identity_id" text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION outbound_creation_identity_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.creation_identity_id := CASE WHEN NEW.topic = 'identity.created'
    THEN NEW.payload ->> 'identity_id' ELSE NULL END;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER outbound_creation_identity_key
BEFORE INSERT OR UPDATE ON outbound_events
FOR EACH ROW EXECUTE FUNCTION outbound_creation_identity_key();
--> statement-breakpoint
-- FORCE is restored before committing; every batch then runs under tenant RLS.
-- No payload is rewritten. Row locks make a concurrent redaction authoritative.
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
        SELECT id FROM outbound_events
        WHERE workspace_id = ws AND (last_id IS NULL OR id > last_id)
        ORDER BY id LIMIT 500
      ) batch;
      IF batch_ids IS NULL THEN COMMIT; EXIT; END IF;
      UPDATE outbound_events SET creation_identity_id = payload ->> 'identity_id'
      WHERE workspace_id = ws AND id = ANY(batch_ids) AND topic = 'identity.created'
        AND creation_identity_id IS DISTINCT FROM payload ->> 'identity_id';
      last_id := batch_ids[cardinality(batch_ids)];
      COMMIT;
    END LOOP;
  END LOOP;
END $$;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_creation_identity_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_creation_identity_idx" ON "outbound_events" USING btree ("workspace_id","creation_identity_id","created_at","id") WHERE topic = 'identity.created';
