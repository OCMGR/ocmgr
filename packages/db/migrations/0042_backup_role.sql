-- The role a dump reads with, so BYPASSRLS stops being an attribute of the
-- credential the application serves with (ADR 0014, ground rule 3).
--
-- `ocmgr backup` has to read past `FORCE ROW LEVEL SECURITY` — that is
-- what a backup *is*, and ADR 0004 makes it impossible for any role that is not
-- exempt. Until this migration the command's answer was to tell the operator
--
--     ALTER ROLE <the role in DATABASE_URL> BYPASSRLS;
--
-- and the role in `DATABASE_URL` is the one every process on the instance logs
-- in with: the migrator, the API, the worker, `psql` on the box. That one line
-- turns the credential sitting in `deploy/.env` into a credential that reads
-- every tenant's rows, permanently, for the sake of one `pg_dump` a night. A
-- forgotten `db.tenant`, an injection, a leaked `.env` — each of them stops
-- being contained by row-level security, and none of them has anything to do
-- with backups.
--
-- So the exemption gets a role of its own, and the role cannot log in.
--
--   * **NOLOGIN.** There is no new credential, nothing to put in `.env`, and
--     nothing to rotate. The backup connects with the same `DATABASE_URL` as
--     everything else and then `SET ROLE ocmgr_backup` — `pg_dump --role`
--     does exactly that, and the transaction that counts the rows for the
--     manifest does `SET LOCAL ROLE` so its numbers are taken through the same
--     eyes as the dump.
--   * **NOINHERIT, and granted to the migrator `WITH INHERIT FALSE, SET
--     TRUE`.** The migrator can *become* this role and does not passively hold
--     its privileges: an ordinary query on an ordinary connection sees exactly
--     what it saw before this migration. This is the same shape migration 0037
--     used for `ocmgr_sweeper`, for the same reason, and
--     `packages/cli/test/backup-role.test.ts` is what checks it.
--   * **Read-only, by construction.** `pg_read_all_data` is Postgres's own
--     predefined role: SELECT on every table, view and sequence in every
--     schema, present and future, and USAGE on the schemas — with no INSERT,
--     UPDATE, DELETE or DDL anywhere, and nothing this migration has to
--     remember to extend when the next table lands. It carries no RLS
--     exemption of its own, which is why BYPASSRLS is set separately below.
--
-- **Why the `auth_*` tables are in the dump rather than excluded.** They hold
-- session rows, verification tokens and the OAuth provider's keys, so the
-- instinct is to leave them out. A restore without them is a database nobody
-- can sign in to, with the workspace-membership rows gone — which is to say not
-- a restore. The control is not selectivity, it is that the plaintext never
-- exists outside the process (`pg_dump` writes to `age`'s stdin) and that the
-- private half of the key is not on this machine. A backup that is safe only
-- because of what it left out is a backup that does not work.
--
-- **What still needs a superuser, once.** `BYPASSRLS` can only be granted by a
-- superuser, and so can membership in a predefined role. On the compose stack
-- and in CI the migrating role *is* the superuser and everything below happens
-- on its own. On a managed Postgres whose role merely owns the schema, the two
-- blocks that need it are skipped rather than failing the migration, the role
-- is created without the exemption, and `ocmgr doctor`'s `backup_role`
-- check prints the two lines to run. That is one superuser statement either
-- way; the difference is what it is aimed at.

-- Cluster-wide, so idempotent: several databases in one cluster share it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_backup') THEN
    BEGIN
      -- The whole point of the role, when the migrator is allowed to say it.
      CREATE ROLE ocmgr_backup NOLOGIN BYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
    EXCEPTION
      WHEN insufficient_privilege THEN
        -- A non-superuser migrator: make the role anyway so every grant below
        -- lands, and leave the one attribute only a superuser can set to the
        -- operator, with `doctor` naming it.
        CREATE ROLE ocmgr_backup NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
    END;
  END IF;
EXCEPTION
  -- Two databases migrating at once (tests, previews) can both pass the check.
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
-- Existing cluster, new ocmgr: the role may already be there without the
-- exemption because an earlier install migrated it as a non-superuser.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_backup' AND rolbypassrls) THEN
    ALTER ROLE ocmgr_backup BYPASSRLS;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- SELECT on everything, in every schema, now and later — including the ones
-- this migration cannot see: `pgboss` is created by the worker on first boot
-- and `outpost` by a third-party migrator, and a dump that cannot read them is
-- a dump that dies partway through.
DO $$
BEGIN
  IF NOT pg_has_role('ocmgr_backup', 'pg_read_all_data', 'USAGE') THEN
    GRANT pg_read_all_data TO ocmgr_backup;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- The fallback, for the cluster where the line above was skipped: explicit
-- SELECT over the schemas that exist, and default privileges so the tables the
-- next migration creates are covered without another migration like this one.
-- It is strictly narrower than `pg_read_all_data` — a schema created later by a
-- role that is not the migrator is not in it — which is why `doctor` reports
-- which of the two an instance got.
DO $$
DECLARE
  s text;
BEGIN
  FOR s IN
    SELECT nspname FROM pg_namespace
     WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO ocmgr_backup', s);
    EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO ocmgr_backup', s);
    EXECUTE format('GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO ocmgr_backup', s);
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA %I GRANT SELECT ON TABLES TO ocmgr_backup', s);
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA %I GRANT SELECT ON SEQUENCES TO ocmgr_backup', s);
  END LOOP;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- A dump of a large community is a long COPY, and a `statement_timeout` set on
-- the login role or in the connection string would abort it partway through and
-- leave a file that looks like a backup.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_backup' AND s.setdatabase = 0
                   AND 'statement_timeout=0' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_backup SET statement_timeout = 0;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
--> statement-breakpoint
-- `SET TRUE` so `pg_dump --role` works; `INHERIT FALSE` so nothing else on that
-- connection quietly gains the exemption. The two halves are the boundary.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_backup', 'SET') THEN
    GRANT ocmgr_backup TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN NULL;
END
$$;
