#!/usr/bin/env bash
# The assertions are JavaScript in single quotes on purpose.
# shellcheck disable=SC2016
# The self-host acceptance sequence.
#
#   bash scripts/evidence/selfhost.sh
#
# The documented sequence in the documented order (AGENTS.md, "Running it as it
# ships"): build, `doctor --init`, `docker compose up`, /healthz, `doctor
# --json`, a workspace, an API key, one contact through /community/v1 and read
# back, in under 15 minutes.
#
# It runs in a pristine export of HEAD (`git archive`), never the working
# checkout, so it cannot read or overwrite somebody's real deploy/.env, and
# under its own compose project on a free port, so it cannot touch a stack
# already running on this machine. A workstation has a warm build cache, so the
# time measured here is not the clean-machine number the criterion is about;
# it is reported, and the 15-minute bound is still enforced.

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

need python3
SRC=$(mktemp -d "${TMPDIR:-/tmp}/ocmgr-selfhost.XXXXXX")
PROJECT=ocmgr-$RUN_ID-selfhost
TAG=ocmgr:evidence-selfhost
PORT=$(free_port)
WORK=$SRC/.evidence
compose() { OCMGR_PORT=$PORT OCMGR_IMAGE=$TAG docker compose -p "$PROJECT" -f "$SRC/deploy/docker-compose.yml" "$@"; }

cleanup() {
  status=$?
  [ -n "${STARTED_AT:-}" ] && log "clean start to verified instance: $(($(date +%s) - STARTED_AT))s"
  if [ "$status" -ne 0 ] && [ -f "$SRC/deploy/.env" ]; then
    # Service state goes in the CI log; raw app and database logs stay beside
    # the evidence, readable by the maintainer only.
    compose ps >&2 || true
    keep_output selfhost-service.log compose logs --no-color --tail 200
  fi
  if [ -f "$SRC/deploy/.env" ]; then compose down -v > /dev/null 2>&1 || true; fi
  rm -rf "$SRC"
  exit "$status"
}
trap cleanup EXIT

git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$SRC"
mkdir -p "$WORK"
STARTED_AT=$(date +%s)

section "build the image"
docker build -t "$TAG" "$SRC"

section "doctor --init writes deploy/.env"
# --user: the image runs as uid 1000 and the export belongs to whoever runs this.
docker run --rm --user "$(id -u):$(id -g)" -v "$SRC/deploy:/env" --entrypoint ocmgr "$TAG" \
  doctor --init --out /env/.env --json > "$WORK/init.json"
pw=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$SRC/deploy/.env")
[ -n "$pw" ] || fail "no POSTGRES_PASSWORD was written"
case "$pw" in change-me | ocmgr | postgres | password) fail "doctor --init wrote a published default" ;; esac
PW="$pw" jsassert "$WORK/init.json" '
  assert.equal(r.created, true); assert.ok(r.added.includes("POSTGRES_PASSWORD"));
  // `--init --json` names the keys it wrote; the values stay in the file.
  assert.ok(!JSON.stringify(r).includes(process.env.PW), "the generated password is in the JSON output");
'
[ "$(file_mode "$SRC/deploy/.env")" = 600 ] || fail "deploy/.env is $(file_mode "$SRC/deploy/.env"), not 600"

section "docker compose up"
compose up -d

section "wait for /healthz on port $PORT"
ok=''
for _ in $(seq 1 150); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" > "$WORK/healthz.json"; then ok=1; break; fi
  sleep 4
done
[ -n "$ok" ] || fail "/healthz never answered"

section "verify the running app and embedded worker privileges"
# tini starts the entrypoint, which execs the Node server. Check the serving
# process itself rather than the separate process started by compose exec.
compose exec -T app node -e '
  const fs = require("node:fs");
  const assert = require("node:assert/strict");
  let status;
  for (const pid of fs.readdirSync("/proc").filter(name => /^\d+$/.test(name))) {
    try {
      const info = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      if (/^PPid:\s+1$/m.test(info) && /^Name:\s+node$/m.test(info)) {
        status = info;
        break;
      }
    } catch (error) {
      // A concurrent health check can exit between listing and reading /proc.
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    }
  }
  assert.ok(status, "expected the Node server under tini");
  assert.match(status, /^Uid:\s+[1-9]\d*\s+[1-9]\d*\s/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    assert.match(status, new RegExp("^" + field + ":\\s+0+$", "m"));
  }
'

section "doctor --json"
# The CI log gets check names and statuses; the full report, with each
# failure's detail and hint, stays in a 0600 file beside the evidence.
doctor_status=0
(umask 077 && compose exec -T app ocmgr doctor --json > "$OUT/selfhost-doctor.json") || doctor_status=$?
node "$SRC/scripts/evidence/doctor-report.mjs" < "$OUT/selfhost-doctor.json" ||
  fail "doctor checks did not pass; the full report is in $OUT/selfhost-doctor.json"
[ "$doctor_status" -eq 0 ] || fail "doctor exited $doctor_status; the full report is in $OUT/selfhost-doctor.json"

section "a workspace and an API key, through the CLI in the container"
compose exec -T app ocmgr workspace create --name "Self-host acceptance" --json > "$WORK/ws.json"
WS=$(jsfield "$WORK/ws.json" 'r.id')
compose exec -T -e OCMGR_WORKSPACE="$WS" app \
  ocmgr apikey create --name evidence --scopes read,write --json > "$WORK/key.json"
TOKEN=$(jsfield "$WORK/key.json" 'r.token')
rm -f "$WORK/key.json"
case "$TOKEN" in ocmgr_live_*) ;; *) fail "apikey create did not print an ocmgr_live_ token" ;; esac

section "push one contact through /community/v1 and read it back"
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"id":"u-1","fullName":"Ada Lovelace","email":"ada@example.com"}' \
  "http://127.0.0.1:$PORT/community/v1/source/12345/user" > "$WORK/push.json"
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:$PORT/community/v1/members?email=ada@example.com" > "$WORK/read.json"
MEMBER=$(jsfield "$WORK/push.json" 'r.memberId') jsassert "$WORK/read.json" '
  assert.equal(r.length, 1);
  // The push and the read must be the same person: a layer that accepts writes
  // into a hole would pass anything weaker.
  assert.equal(r[0].member_id, process.env.MEMBER); assert.equal(r[0].fullName, "Ada Lovelace");
'
jsassert "$WORK/push.json" 'assert.equal(r.status, "accepted"); assert.ok(r.observationsWritten > 0);'

elapsed=$(($(date +%s) - STARTED_AT))
echo "{\"seconds\":$elapsed,\"budget\":900,\"revision\":\"$(git -C "$ROOT" rev-parse HEAD)\",\"ok\":$([ "$elapsed" -le 900 ] && echo true || echo false)}" > "$OUT/selfhost.json"
[ "$elapsed" -le 900 ] || fail "${elapsed}s exceeds the 15-minute acceptance criterion"
log ""
log "selfhost: ok in ${elapsed}s"
