-- The role that lets `events.sweep` find work without naming a workspace.
--
-- Until this migration, *nothing* published an outbound event on its own.
-- `events.publish` existed, the worker registered its queue, and no code path
-- anywhere sent it a job — so on a live install every recorded event sat
-- `pending` until a person ran `ocmgr events publish`. A first-class
-- webhook feature whose delivery is a manual command is not a feature; it is a
-- backlog with a nice log page.
--
-- The obvious fix — a five-minute cron that asks which workspaces have pending
-- events — is exactly the read that ADR 0004 makes impossible: `outbound_events`
-- carries FORCE ROW LEVEL SECURITY, so the table owner sees zero rows until it
-- names a tenant, and the tenant is the thing the sweep is trying to discover.
-- `packages/db/src/billing.ts` says the same thing about plans and works around
-- it by asking the *vendor* which workspaces exist. There is no vendor here.
--
-- So: the same answer migration 0011 gave for API keys, which is the only other
-- read in this repository that has to run before a workspace is known. A role
-- whose entire privilege in the database is SELECT on four columns of one table,
-- and a permissive policy that lets it see every row of it.
--
--   * It reads `workspace_id`, `id`, `created_at` and `published_at` — the id,
--     the tenant, the order to work in and whether it is done. Not `payload`,
--     nor `topic` nor `last_error`, any of which is where something about a
--     person could be — the GRANT is column-scoped, so this is enforced
--     by Postgres rather than by the query we happen to have written.
--   * It cannot write, cannot reach any other table, and cannot log in.
--   * It is NOINHERIT and granted to the migrating role WITH INHERIT FALSE, so
--     the owner does not silently pick up the policy below and start reading
--     every workspace's events with no GUC set. `isolation.test.ts` checks that,
--     and it is what caught the same mistake for `ocmgr_key_resolver`.
--
-- What the sweep then does with the pair is open an ordinary `db.tenant()`
-- transaction per workspace, as `ocmgr_app`, and publish from inside it.
-- The wide read is four columns, none of them a body; everything after it is
-- tenant-scoped like the rest of the product.
--
-- `migrations.test.ts` enumerates every non-`tenant_isolation` policy in the
-- database by name and role. This is the second entry in that list, and its
-- header calls a second entry "a design decision, not a detail". This is that
-- decision, written down.

-- Cluster-wide, so idempotent: several databases in one cluster share it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_sweeper') THEN
    CREATE ROLE ocmgr_sweeper NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_sweeper' AND s.setdatabase = 0
                   AND 'statement_timeout=5s' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_sweeper SET statement_timeout = '5s';
  END IF;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_sweeper', 'SET') THEN
    GRANT ocmgr_sweeper TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ocmgr_sweeper;
--> statement-breakpoint
-- Four columns. A sweep needs to know *that* there is an event, *whose* it is,
-- what order to take them in and whether one is already done; it has no business
-- reading what the event says.
GRANT SELECT ("workspace_id", "id", "created_at", "published_at") ON "outbound_events" TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY "outbound_event_sweep" ON "outbound_events"
  AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
