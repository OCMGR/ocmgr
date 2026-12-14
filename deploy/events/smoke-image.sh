#!/bin/sh
# What the self-host workflow proves about a built events image, as one script
# so `test/outpost-egress.test.ts` can run the same assertions against the
# shipped entrypoint with a stand-in Outpost (`--version` goes straight to
# Outpost, so the wrapper prints no banner).
#
#   sh deploy/events/smoke-image.sh ocmgr-outpost:local
#
# With no network and no configuration Outpost refuses to start, which is what
# makes the boot sequence observable in a few seconds:
#   - deny (and anything that is not exactly `allow`): the wrapper's banner,
#     then the proxy listening, then Outpost's own configuration error, and the
#     supervisor exits with Outpost's status, 1;
#   - OCMGR_EGRESS_PRIVATE not passed at all: the same as deny, from the image
#     itself, so an `ENV OCMGR_EGRESS_PRIVATE=allow` baked into the Dockerfile
#     or inherited from a base image fails here;
#   - allow: the banner, no proxy, the same error and status;
#   - a lone `--version` in either mode: Outpost's own output and nothing of
#     the wrapper's, status 0 — the pinned version, unwrapped.
# `docker` is whatever is first on PATH; the test puts a stand-in there, and
# moves the proxy to a free port with OCMGR_SMOKE_LISTEN.
set -u
IMAGE=${1:?usage: smoke-image.sh <image>}
LISTEN=${OCMGR_SMOKE_LISTEN:-127.0.0.1:3128}
VERSION='outpost version 1.10.0'
failed=0

check() {
  # check <description> <command...>: run the command, report, never stop.
  what=$1
  shift
  if "$@"; then
    echo "ok: $what"
  else
    echo "FAILED: $what" >&2
    failed=1
  fi
}
line() { printf '%s\n' "$out" | sed -n "$1p"; }
has() { printf '%s\n' "$out" | grep -q -- "$1"; }
lacks() { ! has "$1"; }
starts() { case "$1" in "$2"*) return 0 ;; esac; return 1; }

run() {
  # run <policy|unset> <args...>: sets $out and $status. `unset` passes no
  # OCMGR_EGRESS_PRIVATE, so the container sees whatever the image defines.
  policy=$1
  shift
  if [ "$policy" = unset ]; then
    out=$(docker run --rm --network none "$IMAGE" "$@" 2>&1)
  else
    out=$(docker run --rm --network none -e "OCMGR_EGRESS_PRIVATE=$policy" "$IMAGE" "$@" 2>&1)
  fi
  status=$?
  printf '%s\n' "--- OCMGR_EGRESS_PRIVATE=$policy $* (exit $status)" "$out"
}

run deny serve
check 'deny: the wrapper names its mode first' \
  test "$(line 1)" = "ocmgr-outpost: egress mode deny: delivery goes through the egress proxy on $LISTEN"
check 'deny: the proxy is listening before Outpost starts' \
  starts "$(line 2)" "ocmgr-egress-proxy: listening on $LISTEN; refusing private"
check "deny: Outpost's own configuration error is reported, after the proxy" \
  starts "$(line 3)" 'config validation error'
check "deny: the supervisor exits with Outpost's status" test "$status" -eq 1

run unset serve
check 'unset: the image denies, and names its mode first' \
  test "$(line 1)" = "ocmgr-outpost: egress mode deny: delivery goes through the egress proxy on $LISTEN"
check 'unset: the proxy is listening before Outpost starts' \
  starts "$(line 2)" "ocmgr-egress-proxy: listening on $LISTEN; refusing private"
check "unset: the supervisor exits with Outpost's status" test "$status" -eq 1

run allow serve
check 'allow: the wrapper names its mode first' \
  test "$(line 1)" = 'ocmgr-outpost: egress mode allow: no egress proxy; delivery can reach private destinations'
check 'allow: no proxy' lacks 'ocmgr-egress-proxy'
check "allow: Outpost's own configuration error is reported, straight after" \
  starts "$(line 2)" 'config validation error'
check "allow: Outpost's status" test "$status" -eq 1

# The original and rebuilt binaries report the same version. Force the server
# to parse the new setting before validation or network access. An unpatched
# server ignores it and complains about missing log storage instead.
out=$(docker run --rm --network none -e LOG_WRITE_RETRY_SECONDS=invalid "$IMAGE" serve 2>&1)
status=$?
check 'serve: the server parses the log write retry setting' has 'LogWriteRetrySeconds'
check 'serve: an invalid log write retry setting stops startup' test "$status" -eq 1

for policy in deny allow; do
  run "$policy" --version
  check "$policy --version: the pinned Outpost" test "$out" = "$VERSION"
  check "$policy --version: exits 0" test "$status" -eq 0
done

exit "$failed"
