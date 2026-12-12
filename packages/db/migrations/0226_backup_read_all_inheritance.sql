-- Migration 0042 created the backup role NOINHERIT. On PostgreSQL 16+ that
-- also defaults a new membership's inherit_option to false, so its grant of
-- pg_read_all_data did not cover schemas created later (notably pg-boss).
-- Enable inheritance on this membership only. The backup role stays NOLOGIN
-- and NOINHERIT; the migrator's membership stays INHERIT FALSE, SET TRUE.
DO $$
BEGIN
  IF NOT pg_has_role('ocmgr_backup', 'pg_read_all_data', 'USAGE') THEN
    GRANT pg_read_all_data TO ocmgr_backup WITH INHERIT TRUE;
  END IF;
EXCEPTION
  -- Managed Postgres may require a superuser to grant a predefined role.
  -- Doctor reports the missing inherited access and the exact operator fix.
  WHEN insufficient_privilege THEN NULL;
END
$$;
