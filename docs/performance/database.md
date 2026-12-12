# Database: the slow-query report

OCMGR runs on plain Postgres (Compose, OCMGR's hosted cells, or whatever an
operator brings), so there is no hosted "slow queries" page. The equivalent is
`pg_stat_statements`, and the Compose database configuration preloads it
together with `auto_explain`. This page is how to
turn it on, read it, and what to do with what it says.

## What is configured

`deploy/docker-compose.yml` starts Postgres with:

| Setting | Value | Why |
| --- | --- | --- |
| `shared_preload_libraries` | `pg_stat_statements,auto_explain` | both are preload libraries; a change is a restart |
| `compute_query_id` | `auto` | `pg_stat_statements` needs query ids |
| `auto_explain.log_min_duration` | `-1` | disables automatic plan logging for application queries, including authentication |
| `auto_explain.log_parameter_max_length` | `0` | omits the list of bound parameter values when a diagnostic session enables plan logging |
| `auto_explain.log_format` | `json` | machine-readable in the log shipper |
| `log_min_duration_statement` | `1000` | log statements taking at least one second |
| `log_parameter_max_length` | `0` | omit bound parameter values from statement logs |
| `log_parameter_max_length_on_error` | `0` | omit bound parameter values on errors too |
| `log_lock_waits` | `on` | log waits longer than `deadlock_timeout` (normally one second) |
| `track_io_timing` | `on` | measure time spent reading and writing blocks |
| `jit` | `off` | JIT compilation cost 0.4 to 0.8 s per call on Fly Test's members list and the publish claim, more than the queries it sped up; these are short OLTP statements |
| `effective_io_concurrency` | `200` | concurrent I/O per session for bitmap heap scans on SSD storage |
| `wal_compression` | `lz4` | compresses the full-page images written after each checkpoint; a forced-checkpoint fixture import wrote 6% less WAL (zstd 10%, at more CPU on shared vCPUs). Reloadable; flex sets it through the cluster helper |
| `log_autovacuum_min_duration` | `10s` | log automatic vacuums taking at least ten seconds |

For self-hosted Compose, set `POSTGRES_EFFECTIVE_IO_CONCURRENCY` in `deploy/.env`
to suit the database volume and recreate the `db` service to apply it. For a
single spinning disk, PostgreSQL suggests starting with 1. [PostgreSQL 17 I/O settings](https://www.postgresql.org/docs/17/runtime-config-resource.html#GUC-EFFECTIVE-IO-CONCURRENCY)

Preloading the library is not the same as creating the extension. The
extension is created once per database, by the operator role, after the first
boot with the library loaded:

```sql
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
SELECT * FROM pg_stat_statements_info;   -- errors if the library is not preloaded
```

It is deliberately not a migration: `CREATE EXTENSION pg_stat_statements` needs
a superuser, and the migration role on a managed database is usually not one.

To capture a plan, open a superuser session on a diagnostic database containing
synthetic data and run the following in that session. Custom plans can show
values in index conditions and filters even when the parameter list is omitted.

```sql
BEGIN;
SET LOCAL auto_explain.log_min_duration = 0;
SELECT count(*) FROM pg_class;
ROLLBACK;
```

The database log contains the plan for this query. Other sessions keep their
normal settings.

Earlier Compose and Fly configurations sampled plans from application sessions.
Treat database logs from that period, including any shipped copies, as potentially
containing session tokens, provider credentials or community data. Restrict access
and apply the owner's retention policy to those copies. If someone outside the
approved audience had access, follow the incident response procedure to revoke
affected sessions and rotate exposed credentials. [Logging policy](../compliance/policies/logging-monitoring.md)

### Compose

`docker compose up -d db`, run from `deploy/`, recreates the container with the
new command. From the repository root, run:

```sh
docker compose -f deploy/docker-compose.yml up -d db
docker compose -f deploy/docker-compose.yml exec db psql -U ocmgr -d ocmgr -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'
```

### Managed Postgres

Most managed providers preload `pg_stat_statements` already and let the
database owner run `CREATE EXTENSION`; `auto_explain` usually needs a support
request or a parameter group. Check `SHOW shared_preload_libraries` before
assuming either.

Before moving to Fly Managed Postgres, run the MPG compatibility drill
(`scripts/db-drill.ts`). It reports `pg_stat_statements` and `pg_stat_monitor` availability separately;
neither absence fails the core compatibility probes. The report below queries
`pg_stat_statements`, not `pg_stat_monitor`: where only the latter is available,
an adapted report and verified preload/query privileges are still required.
An available extension alone does not prove the slow-query report works.

## Reading it

[`sql/top-statements.sql`](sql/top-statements.sql) ranks the top twenty
statements by total and by mean execution time, with buffer, temp-file and WAL
counters. [`sql/database-health.sql`](sql/database-health.sql) lists open
transactions with their age and blockers, and the tables with the most dead
tuples. Run both as the operator role:

```sh
# Flex: set OCMGR_FLY_DB_APP to the actual database app (Fly Test uses the -db-flex suffix).
export OCMGR_FLY_DB_APP="${OCMGR_FLY_DB_APP:-${OCMGR_FLY_NAME}-db}"
fly postgres connect --app "$OCMGR_FLY_DB_APP" --database ocmgr --user postgres < docs/performance/sql/top-statements.sql
# Single-node Fly:
fly ssh console --app "$OCMGR_FLY_NAME-db" --command 'psql -U ocmgr -d ocmgr' < docs/performance/sql/top-statements.sql
docker compose -f deploy/docker-compose.yml exec -T db psql -U ocmgr -d ocmgr < docs/performance/sql/top-statements.sql
```

`pg_stat_statements` accumulates from the last reset; `SELECT
pg_stat_statements_reset()` before a measured run. Tenant queries run as the
RLS application role with a `SET LOCAL` workspace, so an `EXPLAIN` taken as the
owner role can miss the RLS predicate: reproduce a slow statement inside
`db.tenant(workspaceId, …)`, or `SET ROLE` and the same GUC, before trusting
the plan. Query text and plans can carry personal data in literals; keep them
in operational logs, and sanitise anything committed here.

## What to watch

The 2026-09-22 review (`local/review-2026-09-22/database.md`, gitignored;
tracked in `fp` under CF-zdbykrct) named the statements worth measuring first:
the organisation aggregates inside profile recompute, the full-profile rebuild
holding its graph transaction across the analytics refresh, member search
paging with `OFFSET` after aggregation, and the inbound and sink retention
sweeps. A dated table of their `total_ms`, `mean_ms` and `calls` before and
after each change belongs in this directory, in the shape of
[`cli-startup.md`](cli-startup.md).

## Slow statements, lock waits and autovacuum in the log

For flex, set `OCMGR_FLY_DB_APP` to the actual database app (for Fly Test,
`ocmgr-fly-test-db-flex`); for single-node Fly use `$OCMGR_FLY_NAME-db`:

```sh
fly logs --app "$OCMGR_FLY_DB_APP" --no-tail | grep -E 'duration:|still waiting for|automatic vacuum'
```

After the timestamp/severity prefix, Postgres 17 slow-statement messages use
`duration: N ms  statement:` (prepared execution can say `execute` instead).
Lock waits include `process N still waiting for ShareLock on …`; the lock type
varies with the contention. Long vacuums start `automatic vacuum of table`.
Correlate the timestamp and process with the transaction/blocker report; these
logs do not yet identify the application request or job that issued the SQL.

Statement text is logged, never bound values with these settings. Inline
literals can still appear, so database logs remain under the
[logging policy's access rule](../compliance/policies/logging-monitoring.md).
Do not ship them to a third party until the owner approves a destination.
