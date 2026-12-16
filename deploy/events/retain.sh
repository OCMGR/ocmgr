#!/bin/sh
# Only the delivery engine's schema, as its own restricted role. No core tables.
# Reviewed through Outpost 1.11.1: migration 000011 adds only attempts.latency_ms
# and 1.7 to 1.11.1 add no Postgres migration; events and attempts (including
# partitions) remain the complete payload inventory.
# The opt-in API outpost-upgrade-live test runs this script as ocmgr_outpost
# against populated 1.2 tables migrated by the real 1.11.1 binary.
#
# Daily leaves expire by detach/drop. Bounded deletes handle populated defaults,
# the partial UTC boundary day, and recent retries carrying old event payloads.
# Partition maintenance cannot reach core tables; it uses Outpost's owner login.
#
# The deletes are batched, and that is the whole design rather than a
# refinement. A single `DELETE ... WHERE time < now() - 14 days` under a 60s
# statement_timeout is all-or-nothing: on the first sweep of an install that has
# been delivering for months, the statement runs out of time, the transaction
# rolls back, and the next minute runs the identical too-large statement again.
# It never makes progress, nothing is ever expired, and the only symptom is a
# health check flapping — while the 14-day bound this file exists to enforce
# quietly stops being true. Bounded batches cannot do that: each one either
# commits or loses only itself, and a backlog drains over as many sweeps as it
# takes. `oauth.sweep` (ADR 0026) reached the same conclusion; the numbers here
# are its numbers.
set -eu
if [ "${EVENT_LOG_RETENTION_DAYS:-}" != 14 ]; then
  echo 'EVENT_LOG_RETENTION_DAYS must be 14' >&2
  exit 1
fi
# Bound tuning values before putting them into SQL or arithmetic.
#
# Every one of these knobs may only make retention *faster*: the batch size and
# the batch cap start at their defaults and go up, and the pause starts at its
# default and goes down. A floor of 1 would let an operator set one row per
# sweep — fifty thousand times slower than the default, so an install that
# delivers anything at all never expires a backlog — and the 14-day bound ADR
# 0016's obligation rests on would quietly stop being true, which is the exact
# failure the batching above exists to prevent. Turning retention off is not a
# supported setting, so it is not a reachable one.
bounded() {
  case "$2" in ''|*[!0-9]*) echo "$1 must be an integer from $3 to $4" >&2; exit 1;; esac
  if [ "${#2}" -gt 6 ] || [ "$2" -lt "$3" ] || [ "$2" -gt "$4" ]; then
    echo "$1 must be an integer from $3 to $4" >&2
    exit 1
  fi
}
BATCH=${EVENT_LOG_RETENTION_BATCH_SIZE-1000}
MAX_BATCHES=${EVENT_LOG_RETENTION_MAX_BATCHES-50}
INTERVAL=${EVENT_LOG_RETENTION_INTERVAL_SECONDS-60}
bounded EVENT_LOG_RETENTION_BATCH_SIZE "$BATCH" 1000 10000
bounded EVENT_LOG_RETENTION_MAX_BATCHES "$MAX_BATCHES" 50 1000
bounded EVENT_LOG_RETENTION_INTERVAL_SECONDS "$INTERVAL" 1 60
# PG* variables are passed via environment; credentials never appear in argv/logs.

# One bounded batch. Echoes the number of rows it removed, or fails.
#
# Batched on the primary key rather than on `ctid`: both tables are RANGE
# partitioned on `time`, and a ctid is only unique within one partition.
batch() {
  psql -X -q -t -A -v ON_ERROR_STOP=1 <<SQL
BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
WITH expired AS (
  SELECT "time", id FROM outpost.$1
   WHERE $2
   LIMIT $BATCH
), removed AS (
  DELETE FROM outpost.$1 t USING expired e
   WHERE t."time" = e."time" AND t.id = e.id
  RETURNING 1
) SELECT count(*) FROM removed;
COMMIT;
SQL
}

# Drain one table, at most MAX_BATCHES batches per sweep. Stops early when a
# batch comes back empty; a sweep that hits the cap is still a healthy sweep,
# because the next minute continues where it stopped.
drain() {
  total=0
  i=0
  while [ "$i" -lt "$MAX_BATCHES" ]; do
    if ! n=$(batch "$1" "$2"); then
      return 1
    fi
    n=$(printf '%s' "$n" | tr -dc '0-9')
    if [ -z "$n" ]; then
      return 1
    fi
    total=$((total + n))
    if [ "$n" -eq 0 ]; then
      break
    fi
    i=$((i + 1))
  done
  echo "$total"
}

sweep() {
  # A DDL failure must not stop payload expiry. Busy leaves are retried; bounded
  # row deletion also covers the oldest partial day and leaves not yet dropped.
  if ! psql -X -q -t -A -v ON_ERROR_STOP=1 -f "$(dirname "$0")/partitions.sql"; then
    echo 'Delivery partition maintenance failed; retrying next sweep. Retention continues.' >&2
  fi
  # Attempts carry their own event_data and response_data copies. Use event_time
  # as well as attempt time so retrying an old event cannot extend its retention.
  if ! attempts=$(drain attempts "event_time < now() - interval '14 days' OR \"time\" < now() - interval '14 days'"); then
    return 1
  fi
  if ! events=$(drain events "\"time\" < now() - interval '14 days'"); then
    return 1
  fi
  echo "Delivery log retention completed (14 days): $attempts attempts, $events events."
}

# Vacuum the delivery logs at 2% dead rows rather than PostgreSQL's 20% (ADR
# 0057): they are the largest tables on a cell and lose a day of rows every
# day. Outpost creates them, so a core migration cannot set this; the
# retention login owns them. Storage parameters live on each leaf partition
# (a partitioned parent refuses them) and take SHARE UPDATE EXCLUSIVE, which
# does not block Outpost's reads or writes. A failure here is reported and
# retention carries on: tuning is an optimisation, expiry is the obligation.
# Reconcile every sweep, including leaves created since startup. Only drifted
# leaves need a lock; each failure rolls back that leaf alone and is retried
# next sweep without losing the other leaves' settings.
tune() {
  psql -X -q -t -A -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
SET lock_timeout = '5s';
DO $tune$
DECLARE leaf regclass;
BEGIN
  FOR leaf IN
    SELECT c.oid::regclass
    FROM (
      SELECT relid FROM pg_partition_tree('outpost.attempts') WHERE isleaf
      UNION ALL
      SELECT relid FROM pg_partition_tree('outpost.events') WHERE isleaf
    ) leaves JOIN pg_class c ON c.oid = leaves.relid
    WHERE NOT coalesce(c.reloptions, '{}'::text[]) @> ARRAY[
      'autovacuum_vacuum_scale_factor=0.02',
      'autovacuum_vacuum_threshold=1000',
      'autovacuum_vacuum_insert_scale_factor=0.05'
    ]
    ORDER BY c.oid
  LOOP
    BEGIN
      -- Do not queue behind an autovacuum or another maintenance operation.
      -- Revisit busy leaves on the next sweep.
      EXECUTE format('LOCK TABLE ONLY %s IN SHARE UPDATE EXCLUSIVE MODE NOWAIT', leaf);
      EXECUTE format(
        'ALTER TABLE %s SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000, autovacuum_vacuum_insert_scale_factor = 0.05)',
        leaf);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Delivery log vacuum settings for % not applied (SQLSTATE %); retrying next sweep.', leaf, SQLSTATE;
    END;
  END LOOP;
END
$tune$;
SQL
}

# This script is PID 1 in its container, and the kernel delivers to PID 1 no
# signal it has not installed a handler for: without these traps `docker stop`,
# `compose down` and every Fly deploy waited out the whole grace period and
# then SIGKILLed it. The sleep runs in the background and is waited on, so a
# stop between sweeps lands at once; one during a batch runs when that batch's
# psql returns, and a batch is one transaction either way.
sleeper=
stop() {
  if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null || true; fi
  exit "$1"
}
trap 'stop 143' TERM
trap 'stop 130' INT

while :; do
  if ! tune; then
    echo 'Delivery log vacuum settings not applied; retrying next sweep. Retention continues.' >&2
  fi
  if sweep; then
    date +%s > /tmp/retention-last-success
  else
    echo 'Delivery log retention failed; check database access and delivery migrations.' >&2
    if [ "${RETENTION_ONCE:-0}" = 1 ]; then
      exit 1
    fi
  fi
  if [ "${RETENTION_ONCE:-0}" = 1 ]; then
    exit 0
  fi
  sleep "$INTERVAL" &
  sleeper=$!
  wait "$sleeper"
  sleeper=
done
