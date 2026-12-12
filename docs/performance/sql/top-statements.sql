-- Top statements by total and by mean execution time, for the current database.
-- Needs pg_stat_statements preloaded and created (docs/performance/database.md).
-- Run as the operator role, not the RLS application role.
WITH ranked AS (
  SELECT userid, dbid, queryid, toplevel, calls, rows,
         total_exec_time, mean_exec_time,
         shared_blks_hit, shared_blks_read,
         temp_blks_written, wal_bytes, query,
         row_number() OVER (ORDER BY total_exec_time DESC) AS total_rank,
         row_number() OVER (ORDER BY mean_exec_time DESC) AS mean_rank
  FROM pg_stat_statements
  WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND calls > 0
)
SELECT total_rank, mean_rank,
       userid::regrole AS role,
       queryid, toplevel, calls, rows,
       round(total_exec_time::numeric, 2) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms,
       shared_blks_hit, shared_blks_read,
       temp_blks_written, wal_bytes,
       left(regexp_replace(query, '\s+', ' ', 'g'), 160) AS query
FROM ranked
WHERE total_rank <= 20 OR mean_rank <= 20
ORDER BY total_rank;
-- Quit explicitly: psql under `fly postgres connect` may never see the end of stdin.
\q
