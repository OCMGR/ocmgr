#!/bin/sh
set -eu

# The pinned Outpost binary's own private-address guard (1.8 and later,
# DESTINATIONS_BLOCK_PRIVATE_ADDRESSES) is opt-in and covers webhook
# destinations only, so this image keeps its own boundary for every HTTP
# client. Under OCMGR_EGRESS_PRIVATE=deny — and any value that is not
# exactly `allow`, including unset — every serving process starts behind
# deploy/events/egress-proxy.mjs: the proxy binds 127.0.0.1:3128 first, then
# runs the upstream entrypoint with webhook delivery and every other Go HTTP
# client pointed at it. It exits non-zero only if the proxy cannot bind.
# `allow` starts Outpost without the proxy. Migration touches only Postgres and
# Redis, and runs as it always has.
#
# Under deny the same supervisor also watches Outpost's own /healthz on
# API_PORT: once it has answered healthy, 60 seconds of unhealthy
# answers stop Outpost and exit 1, so the platform restarts it. Outpost 1.11.1
# reconnects RabbitMQ and optionally recovers workers, but still needs this
# safeguard for exhausted restart budgets and other permanent worker failures.
NODE=/opt/ocmgr-egress/node
PROXY=/opt/ocmgr-egress/egress-proxy.mjs
UPSTREAM=/usr/local/bin/entrypoint.sh
LISTEN=127.0.0.1:3128
# Seconds between attempts at migrating on start; one attempt more than delays.
MIGRATE_DELAYS='2 4 8 16'

if [ "${1-}" = migrate ] || { [ "$#" -eq 1 ] && { [ "$1" = --version ] || [ "$1" = --help ]; }; }; then
  exec /bin/sh "$UPSTREAM" "$@"
fi

# Refuse an invalid configured health port before migration or serving.
case "${API_PORT-}" in
  '') HEALTH=http://127.0.0.1:3333/healthz ;;
  *[!0-9]*) echo 'ocmgr-outpost: API_PORT must be a numeric TCP port' >&2; exit 2 ;;
  *)
    if [ "$API_PORT" -lt 1 ] || [ "$API_PORT" -gt 65535 ]; then
      echo 'ocmgr-outpost: API_PORT must be between 1 and 65535' >&2
      exit 2
    fi
    HEALTH="http://127.0.0.1:$API_PORT/healthz"
    ;;
esac

# OCMGR_OUTPOST_MIGRATE_ON_START=1 (Fly's outpost.yaml) applies Outpost's
# migrations here, before serving, instead of from a release Machine
#: Fly's fresh release Machines intermittently could not reach the
# private Upstash Redis ("connect to redis: regular client ping failed: i/o
# timeout") with an image and configuration that had just succeeded, and a
# failed release command aborted every deploy. `migrate apply` is idempotent and
# takes its own locks (golang-migrate's Postgres advisory lock, Outpost's Redis
# `.outpost:migration_lock`); a run that finds the lock held fails and is
# retried here. The cost: a migration that cannot apply now keeps the Machine
# from serving (and fails the deploy's health check) instead of aborting the
# deploy before the running Machine is touched. Like the release command, it
# runs without the egress proxy, since it touches only Postgres and Redis.
#
# A serving command is no arguments, or any argument list naming `serve`
# (`--debug serve` included). Under migrate-on-start an argument
# list this cannot read as serving or not is refused rather than started
# unmigrated: name `serve`, or run `migrate` on its own.
serving=
if [ "$#" -eq 0 ]; then serving=1; fi
for arg in "$@"; do
  if [ "$arg" = serve ]; then serving=1; fi
done
if [ "${OCMGR_OUTPOST_MIGRATE_ON_START-}" = 1 ] && [ -z "$serving" ]; then
  echo "ocmgr-outpost: OCMGR_OUTPOST_MIGRATE_ON_START=1 needs a serving command; name 'serve' among the arguments" >&2
  exit 2
fi

# The egress mode is the first line a starting container logs, before any
# migration: https://ocmgr.com/docs/events/operations tells an operator to read it there.
if [ "${OCMGR_EGRESS_PRIVATE-}" = allow ]; then
  echo 'ocmgr-outpost: egress mode allow: no egress proxy; delivery can reach private destinations' >&2
else
  echo "ocmgr-outpost: egress mode deny: delivery goes through the egress proxy on $LISTEN" >&2
fi

if [ "${OCMGR_OUTPOST_MIGRATE_ON_START-}" = 1 ]; then
  pid=
  # A stop while migrating stops the migration, and starts nothing after it.
  stop_migrating() {
    if [ -n "$pid" ]; then
      kill -TERM "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
    exit "$1"
  }
  trap 'stop_migrating 143' TERM
  trap 'stop_migrating 130' INT
  trap 'stop_migrating 129' HUP
  attempt=1
  for delay in $MIGRATE_DELAYS ''; do
    echo "ocmgr-outpost: applying migrations before serving (attempt $attempt)" >&2
    /bin/sh "$UPSTREAM" migrate apply --yes &
    pid=$!
    status=0
    wait "$pid" || status=$?
    pid=
    [ "$status" -eq 0 ] && break
    if [ -z "$delay" ]; then
      echo "ocmgr-outpost: migrations failed $attempt times (last exit $status); not starting Outpost" >&2
      exit "$status"
    fi
    echo "ocmgr-outpost: migrations failed (exit $status); retrying in ${delay}s" >&2
    sleep "$delay" &
    pid=$!
    wait "$pid" || :
    pid=
    attempt=$((attempt + 1))
  done
  trap - TERM INT HUP
fi

# Metrics-only opt-in for this delivery service, separate from app tracing secrets.
# Run after migrations so their short-lived processes do not export telemetry.
if [ -n "${OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT-}" ]; then
  if [ -z "${OUTPOST_OTEL_EXPORTER_OTLP_HEADERS-}" ] || [ -z "${OCMGR_OUTPOST_CELL-}" ]; then
    echo 'ocmgr-outpost: metrics require OUTPOST_OTEL_EXPORTER_OTLP_HEADERS and OCMGR_OUTPOST_CELL' >&2
    exit 2
  fi
  export OTEL_SERVICE_NAME=ocmgr-outpost
  export OTEL_RESOURCE_ATTRIBUTES="ocmgr.cell=$OCMGR_OUTPOST_CELL"
  export OTEL_EXPORTER_OTLP_ENDPOINT="$OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT"
  export OTEL_EXPORTER_OTLP_HEADERS="$OUTPOST_OTEL_EXPORTER_OTLP_HEADERS"
  export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
  export OTEL_METRICS_EXPORTER=otlp
  export OTEL_TRACES_EXPORTER=none OTEL_LOGS_EXPORTER=none
fi

if [ "${OCMGR_EGRESS_PRIVATE-}" = allow ]; then
  exec /bin/sh "$UPSTREAM" "$@"
fi

# Outpost's destination proxy setting, which Go applies to every webhook
# destination, loopback included, and which RabbitMQ and Kafka also tunnel
# through with CONNECT; the environment variables below are never used for a
# literal localhost or loopback address. A private broker is therefore refused
# like a private webhook, including the operator's own internal RabbitMQ
# (2026-11-18). (DESTINATIONS_WEBHOOK_PROXY_URL, the
# webhook-only name, is deprecated since Outpost 1.7.)
export DESTINATIONS_PROXY_URL="http://$LISTEN"
# Every other Go HTTP client in the process: the hookdeck transport, telemetry.
export HTTP_PROXY="http://$LISTEN" HTTPS_PROXY="http://$LISTEN"
export http_proxy="http://$LISTEN" https_proxy="http://$LISTEN"
export NO_PROXY='' no_proxy=''
exec "$NODE" "$PROXY" --listen "$LISTEN" --health-url "$HEALTH" -- /bin/sh "$UPSTREAM" "$@"
