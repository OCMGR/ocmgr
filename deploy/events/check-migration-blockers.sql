-- Read-only preflight; run with visibility of all database sessions.
-- Do not print query text: another session's statement can contain credentials.
SELECT DISTINCT a.pid, a.usename, a.application_name, a.state,
       clock_timestamp() - a.xact_start AS transaction_age,
       a.wait_event_type, a.wait_event, pg_blocking_pids(a.pid) AS blocking_pids
FROM pg_stat_activity a
WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
  AND a.backend_type = 'client backend'
  AND (a.usename = 'ocmgr_outpost' OR a.xact_start IS NOT NULL)
ORDER BY a.pid;
-- Be conservative: with publishers paused, require no other open transaction,
-- and no Outpost connection (including an idle reader that could start work).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_stat_activity a
    WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
      AND a.backend_type = 'client backend'
      AND (a.usename = 'ocmgr_outpost' OR a.xact_start IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Stop Outpost readers/writers and finish open transactions before migrating';
  END IF;
END $$;
