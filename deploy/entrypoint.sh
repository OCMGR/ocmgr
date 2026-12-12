#!/bin/sh
# The compose `app` entrypoint: migrate, then run whatever was asked for
# (`serve`, by default).
#
# Migrations run under a Postgres advisory lock inside `ocmgr migrate`, so
# two replicas starting at once is safe: one applies, the other waits and then
# finds nothing to do. Upgrades are therefore `docker compose pull && up -d`
# with no separate migration step to remember.
set -eu

log() { printf '%s entrypoint: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

# `depends_on: service_healthy` already waits for Postgres, but a database that
# restarts under us should not turn into a crash loop with no explanation.
max_attempts=${OCMGR_MIGRATE_ATTEMPTS:-10}
if ! [ "$max_attempts" -ge 0 ] 2>/dev/null; then
  log "OCMGR_MIGRATE_ATTEMPTS must be a nonnegative integer"
  exit 1
fi
attempt=1
until ocmgr migrate --json; do
  if [ "$attempt" -ge "$max_attempts" ]; then
    log "migrations failed after ${attempt} attempts; giving up"
    exit 1
  fi
  log "migrations failed (attempt ${attempt}); retrying in 3s"
  attempt=$((attempt + 1))
  sleep 3
done

# `serve` takes the public URL as a flag; the compose file supplies it as an
# environment variable because that is the only thing an `.env` file can set.
if [ "${1:-}" = "serve" ] && [ -n "${OCMGR_PUBLIC_URL:-}" ]; then
  explicit_public_url=false
  for argument in "$@"; do
    case "$argument" in
      --public-url|--public-url=*) explicit_public_url=true ;;
    esac
  done
  if [ "$explicit_public_url" = false ]; then
    set -- "$@" --public-url "${OCMGR_PUBLIC_URL}"
  fi
fi

# Command arguments can contain credentials; keep them out of container logs.
log "starting ocmgr"
exec ocmgr "$@"
