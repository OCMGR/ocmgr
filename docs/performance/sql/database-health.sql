-- Connections, long transactions, blockers, and the tables autovacuum is behind on.
SELECT pid, application_name, usename, state,
       now() - xact_start AS transaction_age,
       wait_event_type, wait_event,
       pg_blocking_pids(pid) AS blockers
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY xact_start NULLS LAST;

SELECT schemaname, relname,
       n_live_tup, n_dead_tup,
       n_tup_ins, n_tup_upd, n_tup_del, n_tup_hot_upd,
       last_autovacuum, last_autoanalyze,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC
LIMIT 30;

SHOW max_connections;
SHOW autovacuum_vacuum_scale_factor;
SHOW autovacuum_vacuum_threshold;
-- Quit explicitly: psql under `fly postgres connect` may never see the end of stdin.
\q
