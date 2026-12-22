# shellcheck shell=bash
# Every variable here is read by the scripts that source it.
# shellcheck disable=SC2034
# Shared helpers for the evidence runs (ADR 0055). Sourced, not executed.
#
# These were GitHub Actions jobs until CI left GitHub Actions. They run on
# the maintainer's workstation now, through `pnpm ci:local evidence`, so they
# have to work on macOS as well as Linux: no `stat -c`, no GNU-only flags, and
# JSON assertions in Node rather than Python, because Node is the one runtime
# every machine that builds this repository already has.

set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
# Where a run keeps what it found. ci-local.mjs sets it per run; a script run
# by hand writes to a temporary directory and says where.
OUT=${OCMGR_EVIDENCE_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/ocmgr-evidence.XXXXXX")}
mkdir -p "$OUT"
# One suffix per run for every container, network and volume, so a run never
# touches something somebody else named, and the cleanup only removes its own.
RUN_ID=${OCMGR_EVIDENCE_RUN_ID:-ev$$}
POSTGRES_IMAGE=postgres:17.11@sha256:67f41722b7a8cbdb868a44a4995c846eddfdc2973bccb291ce937dce88ad5675

log() { printf '%s\n' "$*" >&2; }
fail() { log "FAILED: $*"; exit 1; }
section() { log ""; log "== $*"; }

# keep_output <file> <command...>: after a failure, save a command's output (a
# container's logs, a full doctor report) as a 0600 file in $OUT rather than in
# the CI log, which people and agents read and quote. The path is logged.
keep_output() {
  local file=$OUT/$1
  shift
  (umask 077 && "$@" > "$file" 2>&1) || true
  log "kept in $file"
}

# A secret that must never be printed. Kept in a variable; nothing here echoes it.
random_hex() { openssl rand -hex "$1"; }

# jsassert <file> <javascript body>: run the body with `r` bound to the file's
# JSON. A thrown error or a falsy `assert` fails the script.
jsassert() {
  node -e '
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    new Function("r", "assert", process.argv[2])(r, assert);
  ' "$1" "$2"
}

# jsfield <file> <expression>: print one value from a JSON file.
jsfield() {
  node -e '
    const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const v = new Function("r", "return " + process.argv[2])(r);
    process.stdout.write(String(v ?? ""));
  ' "$1" "$2"
}

# The file mode, portably (GNU and BSD stat disagree on the flag).
file_mode() { node -e 'process.stdout.write((require("node:fs").statSync(process.argv[1]).mode & 0o777).toString(8))' "$1"; }

free_port() {
  node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})'
}

wait_for_postgres() {
  local name=$1
  for _ in $(seq 1 60); do
    docker exec "$name" pg_isready -U ocmgr -d ocmgr > /dev/null 2>&1 && return 0
    sleep 2
  done
  docker exec "$name" pg_isready -U ocmgr -d ocmgr
}

need() { command -v "$1" > /dev/null 2>&1 || fail "$1 is not installed"; }
need docker
need node
need openssl
