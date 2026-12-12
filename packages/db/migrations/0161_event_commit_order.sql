CREATE TABLE "event_commits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"seq" bigserial NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_commits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD COLUMN "commit_id" uuid;--> statement-breakpoint
ALTER TABLE "event_commits" ADD CONSTRAINT "event_commits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_commits_workspace_seq_key" ON "event_commits" USING btree ("workspace_id","seq");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "event_commits" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- CF-eiviqgeg: the order `GET /v1/events` pages in is the order the log was
-- committed in. `occurred_at` is the change's time (a source's own timestamp,
-- a merge's clock read before it commits) and `created_at` the insert's, and
-- a long transaction commits long after either, so a poller that remembered
-- one silently skipped what committed late. Each transaction that records
-- events gets one `event_commits` row, numbered as it commits:
--
-- * `outbound_events_commit_token` (BEFORE INSERT) stamps every row with its
--   transaction's token, kept in a transaction-local setting. A savepoint
--   that rolls back takes the setting and its rows with it; the next row
--   draws a fresh token.
-- * `outbound_events_commit_order` (a constraint trigger, DEFERRABLE
--   INITIALLY DEFERRED) runs at commit, takes a per-workspace advisory lock
--   and inserts the token's row, drawing `seq`. The lock is held until the
--   commit is visible (Postgres releases locks after it marks the transaction
--   committed), so the next transaction to draw a `seq` in the workspace
--   draws it after this one is visible: a row seen later always has a higher
--   `seq` than every row seen before it. Only the commit's tail serialises.
--
-- A sequence rather than transaction ids: `pg_dump` restores a sequence's
-- value, and a restored cluster's transaction ids start again from the bottom.
ALTER TABLE event_commits FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON event_commits TO ocmgr_app;
--> statement-breakpoint
-- The commit trigger runs as the transaction's role. It names the token and
-- the workspace; `seq` and `created_at` are always the defaults.
GRANT INSERT (id, workspace_id) ON event_commits TO ocmgr_app;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE event_commits_seq_seq TO ocmgr_app;
--> statement-breakpoint
COMMENT ON TABLE event_commits IS 'One row per transaction that recorded outbound events, numbered (seq) at commit under a per-workspace lock: the order GET /v1/events pages in (CF-eiviqgeg). Written only by the outbound_events commit triggers; no personal data; kept with the event log.';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION outbound_events_commit_token() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  token text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.commit_id IS DISTINCT FROM OLD.commit_id THEN
      RAISE EXCEPTION 'an event''s commit is where it sits in the log and does not move (event %)', OLD.id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  token := current_setting('ocmgr.event_commit', true);
  IF token IS NULL OR token = '' OR split_part(token, '/', 1) <> NEW.workspace_id::text THEN
    token := NEW.workspace_id::text || '/' || gen_random_uuid()::text;
    PERFORM set_config('ocmgr.event_commit', token, true);
  END IF;
  NEW.commit_id := split_part(token, '/', 2)::uuid;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS outbound_events_commit_token ON outbound_events;
--> statement-breakpoint
-- On UPDATE only when `commit_id` is named: publish marks and erasure update
-- these rows all the time, and nothing else needs the check (review B-L6).
CREATE TRIGGER outbound_events_commit_token
  BEFORE INSERT OR UPDATE OF commit_id ON outbound_events
  FOR EACH ROW EXECUTE FUNCTION outbound_events_commit_token();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION outbound_events_commit_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Once per token: every later row of the transaction is already ordered.
  IF current_setting('ocmgr.event_commit_ordered', true) IS NOT DISTINCT FROM NEW.commit_id::text THEN
    RETURN NULL;
  END IF;
  -- 20261005 is this lock's own classid in the two-integer namespace.
  PERFORM pg_catalog.pg_advisory_xact_lock(20261005, pg_catalog.hashtext(NEW.workspace_id::text));
  INSERT INTO public.event_commits (id, workspace_id) VALUES (NEW.commit_id, NEW.workspace_id)
    ON CONFLICT (id) DO NOTHING;
  PERFORM pg_catalog.set_config('ocmgr.event_commit_ordered', NEW.commit_id::text, true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS outbound_events_commit_order ON outbound_events;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER outbound_events_commit_order
  AFTER INSERT ON outbound_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION outbound_events_commit_order();
