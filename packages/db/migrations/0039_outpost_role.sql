-- The login role Outpost connects as, so a third-party container stops holding
-- BYPASSRLS over the whole database (CF-lrtgmhpp, ADR 0017, ground rule 3).
--
-- Migration 0034 created the `outpost` schema and said why: Outpost keeps its
-- delivery logs in the app's own Postgres so the optional `events` profile adds
-- no fourth thing to back up. What it did not do was give Outpost a role, so
-- `deploy/docker-compose.yml` defaulted `OUTPOST_POSTGRES_URL` to
-- `${POSTGRES_USER}` — the postgres image's *superuser*. `search_path=outpost`
-- looked like a boundary and was a convenience: an Outpost with a bug, or a
-- compromised image, could read `members`, `observations`, `auth_user` and
-- every tenant's rows, because a superuser is exempt from row-level security
-- and from grants alike.
--
-- So: a role whose entire privilege in this database is its own schema.
--
--   * USAGE and CREATE on `outpost`, and nothing anywhere else. Its migrator
--     (golang-migrate) creates and owns its tables there; ownership of the
--     schema itself stays with the migrating role, so Outpost cannot drop it.
--   * NOBYPASSRLS, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOINHERIT. Every
--     tenant table forces RLS, so even a mistaken grant would not be enough —
--     but the grant is not there either, which is what `outpost-role.test.ts`
--     asserts against `members`, `observations`, `auth_user` and `pgboss.job`.
--   * NOLOGIN, here. A migration cannot know a password: `doctor --init
--     --with-events` generates `OUTPOST_POSTGRES_PASSWORD` into `deploy/.env`,
--     and `ocmgr migrate` applies it with `ALTER ROLE … LOGIN PASSWORD`
--     on every boot, under the same advisory lock, from the environment and
--     never from a file in this repository. A password in a migration would be
--     a published password on every install, which is the mistake
--     `POSTGRES_PASSWORD` already refuses to make.
--
-- `USAGE ON SCHEMA public` is *not* granted here and is not needed: Postgres 15
-- and later grant it to PUBLIC and revoke CREATE from it, so the role can
-- resolve `pg_catalog` and the extension functions without being able to make
-- anything, and no table in `public` grants to PUBLIC.
--
-- If Outpost is ever swapped out (ADR 0017's consequence line), this role, the
-- schema and 0034 go together.

-- Cluster-wide, so idempotent: several databases in one cluster share it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_outpost') THEN
    CREATE ROLE ocmgr_outpost NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  -- Two databases migrating at once (tests, previews) can both pass the check.
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
-- Whoever migrates has to be able to set the password afterwards. A superuser
-- already can; a CREATEROLE migrator can only alter a role it holds ADMIN on,
-- which it gets automatically for a role it created itself — but not for one an
-- earlier database in the same cluster created under a different login. This
-- makes that case work rather than fail on the second install.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_outpost', 'USAGE')
     AND NOT EXISTS (
       SELECT 1 FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles g ON g.oid = m.member
       WHERE r.rolname = 'ocmgr_outpost'
         AND g.rolname = current_user
         AND m.admin_option
     ) THEN
    EXECUTE format('GRANT ocmgr_outpost TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', current_user);
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- The schema 0034 created, and the only thing this role can reach.
CREATE SCHEMA IF NOT EXISTS "outpost";
--> statement-breakpoint
GRANT USAGE, CREATE ON SCHEMA "outpost" TO ocmgr_outpost;
--> statement-breakpoint
-- A publisher waiting on a lock behind a stuck delivery-log write should give
-- up rather than hold the connection open; Outpost's own writes are small.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_outpost' AND s.setdatabase = 0
                   AND 'statement_timeout=30s' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_outpost SET statement_timeout = '30s';
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- `search_path=outpost` is in the connection string too, because golang-migrate
-- resolves `current_schema()` before it does anything. Setting it on the role
-- as well means a psql session opened by hand lands in the same place, and an
-- Outpost release that drops the parameter from its DSN handling does not
-- quietly start creating tables in `public` — which it could not do anyway, but
-- would fail confusingly rather than working.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_outpost' AND s.setdatabase = 0
                   AND 'search_path=outpost' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_outpost SET search_path = 'outpost';
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
