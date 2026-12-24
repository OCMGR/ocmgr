/** Read-only server statistics, shared with the load-test observer and doctor. */
export interface StatisticsDb {
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}
export const STATISTICS_SQL = {
  // Sum at most 10,000 entries plus an overflow witness; pg_ls_waldir itself
  // enumerates the directory, so the sampler also enforces a two-second timeout.
  // Never return file names or archive commands to the application.
  wal: `select coalesce(sum(size), 0)::float8 as bytes, bool_or(capped) as capped
    from (select size, count(*) over () > 10000 as capped
      from (select size from pg_ls_waldir() limit 10001) witness limit 10000) sampled`,
  walSettings: `select pg_size_bytes(current_setting('max_wal_size'))::float8 as bytes`,
  recovery: `select pg_is_in_recovery() as recovery`,
  // Filter filenames inside PostgreSQL; only the count crosses the connection.
  archivePending: `select count(*)::float8 as pending
    from pg_ls_archive_statusdir() where name like '%.ready'`,
  archiver: `select current_setting('archive_mode') <> 'off' as enabled,
    pg_is_in_recovery() as recovery,
    extract(epoch from now() - last_archived_time)::float8 as lag,
    failed_count::float8 as failed,
    extract(epoch from last_archived_time)::float8 as archived_time,
    extract(epoch from last_failed_time)::float8 as failed_time,
    extract(epoch from stats_reset)::float8 as reset_time,
    extract(epoch from pg_postmaster_start_time())::float8 as start_time
    from pg_stat_archiver`,
  // The WAL generated so far: what a restore would have to replay once archived.
  // The insert position, not the write position, which trails it by up to the WAL
  // writer's delay. Null on a standby, where the function raises and a primary's
  // RTO is not this node's to report.
  walPosition: `select case when pg_is_in_recovery() then null
    else pg_current_wal_insert_lsn()::text end as lsn,
    system_identifier::text as system_id from pg_control_system()`,
  // Fixed names; at most 1,000 physical relations per name, plus a cap witness.
  // Statistics functions address OIDs directly rather than joining the all-tables view.
  tables: `select names.name as table,
    sum(pg_total_relation_size(relations.relid))::float8 as bytes,
    sum(pg_stat_get_dead_tuples(relations.relid))::float8 as dead,
    max(extract(epoch from now() - greatest(pg_stat_get_last_vacuum_time(relations.relid),
      pg_stat_get_last_autovacuum_time(relations.relid))))::float8 as vacuum_age,
    bool_or(relations.capped) as capped
    from unnest($1::text[]) names(name)
    join pg_class c on c.oid = to_regclass(names.name)
    cross join lateral (
      select relid, count(*) over () > 1000 as capped from (
        select c.oid as relid where c.relkind <> 'p'
        union all
        select relid::oid from pg_partition_tree(c.oid) where c.relkind = 'p' and isleaf limit 1001
      ) physical limit 1000
    ) relations group by names.name`,
  // Planner page estimates include table/index/TOAST relations; no filesystem walk.
  database: `select coalesce(sum(greatest(relpages, 0)), 0)::float8
      * current_setting('block_size')::float8 as bytes, bool_or(capped) as capped
    from (select relpages, count(*) over () > 10000 as capped
      from (select relpages from pg_class order by oid limit 10001) witness limit 10000) sampled`,
  replication: `select pg_is_in_recovery() as recovery,
    extract(epoch from pg_postmaster_start_time())::float8 as start_time,
    count(*) filter (where state = 'streaming')::int as standbys,
    extract(epoch from max(replay_lag))::float8 as lag, bool_or(capped) as capped
    from (select state, replay_lag, count(*) over () > 1000 as capped
      from (select state, replay_lag from pg_stat_replication limit 1001) witness limit 1000) sampled`,

  // Seconds since each scheduled dump last worked: finished, and read back from the
  // bucket when its target is a URL (the uploader stores https; a local dump
  // stores a directory). A kind that never has counts from its first attempt, so a
  // new instance whose every dump fails still ages. Skips are not attempts: an
  // instance with nowhere to write has no series rather than an ageing one.
  dumps: `select kind, extract(epoch from now() - coalesce(
      max(finished_at) filter (where status = 'ok'
        and (off_machine or coalesce(target, '') !~ '^[a-z][a-z0-9+.-]*://')),
      min(started_at)))::float8 as age
    from ops.backup_runs where kind in ('full', 'decisions') and status <> 'skipped'
    group by kind`,

  permission:
    "select pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') as readable, current_user as role",
  locks: `select count(*)::int as waiting,
    extract(epoch from max(now() - query_start))::int as longest
    from pg_stat_activity where wait_event_type = 'Lock'`,
  connections: `select coalesce(nullif(application_name, ''), usename::text, '?') as app,
    coalesce(state, '?') as state, count(*)::int as n
    from pg_stat_activity where backend_type = 'client backend' group by 1, 2 order by 3 desc`,
  // Exclude sessions in other databases, such as a base backup's session in `postgres`.
  transaction: `select extract(epoch from max(now() - xact_start))::int as longest
    from pg_stat_activity where xact_start is not null and pid <> pg_backend_pid()
    and backend_type = 'client backend' and datname = current_database()`,
} as const;
export async function statisticsPermission(
  db: StatisticsDb,
): Promise<{ readable: boolean; role: string }> {
  const { rows } = await db.query<{ readable: boolean; role: string }>(STATISTICS_SQL.permission);
  return rows[0] ?? { readable: false, role: 'application_login' };
}
