-- Extensions (ADR 0002: pg_trgm, unaccent, pgcrypto are the only ones) and the
-- two application roles (ADR 0004, ADR 0016). Roles are cluster-wide, so this
-- is idempotent: several databases in one cluster (tests, previews) share them.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS "pg_trgm";
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS "unaccent";
--> statement-breakpoint

-- ocmgr_app: what `db.tenant()` runs as. NOLOGIN, no BYPASSRLS, DML only.
-- Grants are added table by table in 0002 once the tables exist.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_app') THEN
    CREATE ROLE ocmgr_app NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  -- Two databases migrating at once (tests, previews) can both pass the check.
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
-- Applied at session start for login roles only; `db.tenant()` mirrors it with
-- SET LOCAL because SET ROLE does not re-read per-role settings. Guarded so a
-- second database migrating in the same cluster does not rewrite the row.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_app' AND s.setdatabase = 0
                   AND 'statement_timeout=30s' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_app SET statement_timeout = '30s';
  END IF;
END
$$;
--> statement-breakpoint

-- ocmgr_redactor: the future `redact_member()` path (ADR 0016). It is the
-- only role the observations append-only trigger lets through. No code uses it yet.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_redactor') THEN
    CREATE ROLE ocmgr_redactor NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  -- Two databases migrating at once (tests, previews) can both pass the check.
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_redactor' AND s.setdatabase = 0
                   AND 'statement_timeout=5min' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_redactor SET statement_timeout = '5min';
  END IF;
END
$$;
--> statement-breakpoint

-- The role running migrations is the one the app pool logs in as; it must be
-- able to SET ROLE to both.
-- Checked for SET, not MEMBER: a CREATEROLE user that created the role already
-- holds membership with ADMIN OPTION but without SET, which is not enough.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_app', 'SET') THEN
    GRANT ocmgr_app TO CURRENT_USER WITH SET TRUE;
  END IF;
  IF NOT pg_has_role(current_user, 'ocmgr_redactor', 'SET') THEN
    GRANT ocmgr_redactor TO CURRENT_USER WITH SET TRUE;
  END IF;
END
$$;
