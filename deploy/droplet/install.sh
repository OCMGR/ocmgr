#!/usr/bin/env bash
# Install ocmgr on a fresh Ubuntu 24.04 machine (a DigitalOcean droplet,
# a Hetzner box, any VPS) and leave it serving.
#
#   curl -fsSL https://raw.githubusercontent.com/OCMGR/ocmgr/main/deploy/droplet/install.sh | sudo bash
#   sudo ./install.sh --domain ocmgr.example.com --json
#
# Idempotent from top to bottom: every step checks whether it has already been
# done. Re-running it is how you upgrade, and how an agent recovers from a step
# that failed halfway.
set -euo pipefail

REPO_URL="${OCMGR_REPO_URL:-https://github.com/OCMGR/ocmgr.git}"
REPO_REF="${OCMGR_REPO_REF:-main}"
INSTALL_DIR="${OCMGR_DIR:-/opt/ocmgr}"
DOMAIN=""
JSON=0
SKIP_FIREWALL=0
WITH_EVENTS=0

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

  --domain <host>   A DNS name already pointing at this machine. Turns on the
                    `tls` compose profile: Caddy takes ports 80/443 and gets a
                    certificate. Without it the app listens on 127.0.0.1:3000
                    only, which is the right default for a machine you reach
                    over SSH.
  --dir <path>      Where to clone (default /opt/ocmgr).
  --ref <ref>       Branch or tag to check out (default main).
  --with-events     Also bring up the `events` profile (ADR 0017): Outpost,
                    Redis and RabbitMQ, for outbound webhooks. Optional — with
                    it off, every event is still recorded and readable through
                    `GET /v1/events`; it is delivery that needs the profile.
                    Generates the six OUTPOST_* secrets into deploy/.env.
  --no-firewall     Do not touch ufw. Use when something else manages it.
  --json            Print one JSON summary object on stdout; progress on stderr.
  -h, --help        This.
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
    --dir) INSTALL_DIR="${2:?--dir needs a value}"; shift 2 ;;
    --ref) REPO_REF="${2:?--ref needs a value}"; shift 2 ;;
    --with-events) WITH_EVENTS=1; shift ;;
    --no-firewall) SKIP_FIREWALL=1; shift ;;
    --json) JSON=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Progress is stderr, the summary is stdout — the same contract as the CLI, so
# `install.sh --json | jq` works while a human still sees what is happening.
log() { printf '\033[36m==>\033[0m %s\n' "$*" >&2; }
warn() { printf '\033[33m!!!\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31mxxx\033[0m %s\n' "$*" >&2
  if [ "$JSON" = 1 ]; then
    printf '{"ok":false,"error":%s}\n' "$(json_string "$*")"
  fi
  exit 1
}
json_string() { printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'; }

# Put KEY=VALUE in an env file: append when the key is not there, replace when
# it is there saying something else, and say which when it does. Re-running
# this script is both the retry and the upgrade, so the second run's answer has
# to win over the first run's — appending only when the key is absent is how a
# box moved from one domain to another kept the old one.
#
# Only for values this script *derives* from its own arguments. A variable an
# operator chose is not ours to rewrite.
#
# Match literal keys and carry values byte for byte. Python is
# already required by the installer. A same-directory rename avoids truncating
# the live secret-bearing file; a failed write leaves it intact.
env_set() {
  local message
  message="$(python3 - "$1" "$2" "$3" <<'PY'
import os
import stat
import sys
import tempfile

# Follow an operator's symlink as the previous in-place writer did.
file = os.path.realpath(sys.argv[1])
key, value = (os.fsencode(arg) for arg in sys.argv[2:4])
try:
    with open(file, "rb") as source:
        metadata = os.fstat(source.fileno())
        data = source.read()
except FileNotFoundError:
    metadata, data = None, b""

# Keep every existing line ending, including mixed LF/CRLF and no final LF.
# CR in a CRLF record is not part of the value.
lines = data.split(b"\n")
current = None
for i, line in enumerate(lines):
    if line.startswith(key + b"="):
        cr = b"\r" if i < len(lines) - 1 and line.endswith(b"\r") else b""
        current = line[len(key) + 1:len(line) - len(cr)]
        lines[i] = key + b"=" + value + cr
if current == value:
    sys.exit(0)
if current is None:
    ending = b"\r\n" if b"\r\n" in data else b"\n"
    rewritten = data + (ending if data and not data.endswith(b"\n") else b"")
    rewritten += key + b"=" + value + ending
else:
    rewritten = b"\n".join(lines)

fd, temporary = tempfile.mkstemp(prefix=".env-set-", dir=os.path.dirname(file))
try:
    # mkstemp is private from creation, independent of the caller's umask.
    with os.fdopen(fd, "wb") as output:
        output.write(rewritten)
        output.flush()
        if metadata is not None:
            # chown may clear mode bits, so restore mode afterwards.
            os.fchown(output.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(output.fileno(), stat.S_IMODE(metadata.st_mode))
        os.fsync(output.fileno())
    os.replace(temporary, file)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)

# Nothing claiming success is emitted before the rename succeeds.
if current is not None:
    print(f"{os.fsdecode(key)} was {os.fsdecode(current) or 'empty'}, setting it to {os.fsdecode(value)}")
PY
)" || return $?
  if [ -n "$message" ]; then log "$message"; fi
}

[ "$(id -u)" = 0 ] || die "run as root (sudo $0 …): this installs packages and manages the firewall"
# shellcheck source=/dev/null   # a file on the target machine, not in this repo
. /etc/os-release 2>/dev/null || true
[ "${ID:-}" = ubuntu ] || warn "this script is written for Ubuntu 24.04; found ${PRETTY_NAME:-unknown}. Continuing."

STEPS_DONE=()
step() { STEPS_DONE+=("$1"); }

# ---------------------------------------------------------------------------
# 0. The tools every branch below uses.
#
# Unconditional, and it has to be: `ufw`, `git` and `python3` are used further
# down whether or not Docker is already here, and Docker *is* already here on
# the likeliest target of all — a DigitalOcean Docker marketplace droplet. With
# this inside the install branch, `ufw` at step 2 exited 127 under `set -e`,
# with no message and no JSON envelope. `apt-get install` is idempotent, so
# running it every time costs a few seconds on a warm box.
# ---------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
log "installing the base packages (ca-certificates, curl, git, ufw, python3)"
apt-get update -qq
apt-get install -y -qq ca-certificates curl git ufw python3 >/dev/null
for tool in git ufw python3 curl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is still not on PATH after apt-get install"
done
log "check: $(git --version), $(python3 --version)"
step "packages:installed"

# ---------------------------------------------------------------------------
# 1. Docker and the compose plugin, from Docker's own repository.
# ---------------------------------------------------------------------------
if docker compose version >/dev/null 2>&1; then
  log "docker and the compose plugin are already installed ($(docker --version))"
  step "docker:present"
else
  log "installing docker and the compose plugin"
  install -m 0755 -d /etc/apt/keyrings
  if [ ! -f /etc/apt/keyrings/docker.asc ]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
  fi
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  systemctl enable --now docker >/dev/null 2>&1 || true
  step "docker:installed"
fi
# The check after the step, always, whether or not the step ran.
docker compose version >/dev/null 2>&1 || die "docker compose is still not available after installing it"
log "check: $(docker compose version)"

# ---------------------------------------------------------------------------
# 2. Firewall. SSH always; 80/443 only when Caddy will be using them.
# ---------------------------------------------------------------------------
if [ "$SKIP_FIREWALL" = 1 ]; then
  log "skipping the firewall (--no-firewall)"
  step "firewall:skipped"
else
  # 22 first and unconditionally: enabling ufw with SSH closed locks you out of
  # your own machine, and this script is usually run over SSH.
  ufw allow 22/tcp >/dev/null
  if [ -n "$DOMAIN" ]; then
    # Only with --domain, which is the only case anything listens on them: Caddy
    # runs under `--profile tls`, and without it the app binds 127.0.0.1 and
    # 80/443 would be two open ports with nothing behind them.
    log "configuring ufw: 22, 80, 443 (Caddy will use 80/443)"
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
  else
    log "configuring ufw: 22 only (no --domain, so nothing listens on 80/443)"
  fi
  ufw --force enable >/dev/null
  step "firewall:configured"
  ufw status | grep -q '22/tcp' || die "ufw did not take the SSH rule; not enabling a firewall that would lock you out"
  log "check: $(ufw status | tr '\n' ' ' | cut -c1-120)"
fi

# ---------------------------------------------------------------------------
# 3. The checkout.
# ---------------------------------------------------------------------------
if [ -d "$INSTALL_DIR/.git" ]; then
  log "updating the existing checkout in $INSTALL_DIR"
  git -C "$INSTALL_DIR" remote set-url origin "$REPO_URL"
  git -C "$INSTALL_DIR" fetch --quiet --tags origin "$REPO_REF"
  git -C "$INSTALL_DIR" checkout --quiet "$REPO_REF"
  git -C "$INSTALL_DIR" reset --hard --quiet "origin/$REPO_REF" 2>/dev/null \
    || git -C "$INSTALL_DIR" reset --hard --quiet "$REPO_REF"
  step "checkout:updated"
else
  log "cloning $REPO_URL into $INSTALL_DIR"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --quiet --branch "$REPO_REF" "$REPO_URL" "$INSTALL_DIR"
  step "checkout:cloned"
fi
[ -f "$INSTALL_DIR/deploy/docker-compose.yml" ] || die "$INSTALL_DIR does not look like an OCMGR checkout"
REVISION="$(git -C "$INSTALL_DIR" rev-parse --short HEAD)"
log "check: $INSTALL_DIR at $REVISION"

# COMPOSE_PROFILES is cleared for the installer's own commands: it chooses
# each profile explicitly below, in an order that matters (events last), and
# deploy/.env may already name them from an earlier run (written before step 7).
COMPOSE=(env COMPOSE_PROFILES= docker compose -f "$INSTALL_DIR/deploy/docker-compose.yml")
[ -n "$DOMAIN" ] && COMPOSE+=(--profile tls)
# The `events` profile is deliberately *not* in $COMPOSE. Outpost logs in as
# `ocmgr_outpost`, a role migration 0039 creates NOLOGIN because a
# migration cannot know a password — it is `ocmgr migrate`, on the app
# container's boot, that puts OUTPOST_POSTGRES_PASSWORD on it. Starting both at
# once races that, and `outpost-migrate` is `restart: "no"`. So the base stack
# comes up, /healthz proves it migrated, and then the profile starts.
EVENTS_COMPOSE=("${COMPOSE[@]}" --profile events)

# ---------------------------------------------------------------------------
# 4. The image. Built here rather than pulled: there is no published image yet
#    (Phase 1 ships one to GHCR), and building from the checkout means the
#    running code is the code in $INSTALL_DIR, which is what `operate` assumes.
# ---------------------------------------------------------------------------
log "building the image (a few minutes the first time)"
# Plain `docker build`, not `compose build`: the compose file requires
# POSTGRES_PASSWORD (no default, on purpose) and Compose interpolates it for
# every command, `build` included — but the .env that holds it is written by
# `doctor --init` *inside* this image, so at this step there is nothing to read.
docker build -t ocmgr:local "$INSTALL_DIR" >&2
docker image inspect ocmgr:local >/dev/null 2>&1 \
  || die "the image did not build"
log "check: image ocmgr:local exists"

# ---------------------------------------------------------------------------
# 5. The .env, written by doctor --init inside that image. Existing values are
#    never overwritten, which is what makes re-running this script safe.
# ---------------------------------------------------------------------------
INIT_FLAGS=()
[ "$WITH_EVENTS" = 1 ] && INIT_FLAGS+=(--with-events)
# The public URL is the operator's choice, not something doctor can guess.
# With --domain it is known here; without one the loopback default doctor
# writes is what the box answers at from itself.
[ -n "$DOMAIN" ] && INIT_FLAGS+=(--public-url "https://$DOMAIN")
log "writing $INSTALL_DIR/deploy/.env"
# `--user 0:0`, and the reason matters. The image runs as `node` (uid 1000);
# `$INSTALL_DIR/deploy` was created by `git clone` running as root. Without
# this the write is EACCES on any Linux host — which is every host this script
# is for. It works on a developer's Docker Desktop, where virtiofs remaps
# ownership, so the identical command in AGENTS.md and the deploy-local skill
# is fine and this one was not.
#
# stderr is kept, not discarded: `2>/dev/null` meant a failure left an empty
# file and an error message pointing at it.
if ! docker run --rm --user 0:0 \
  -v "$INSTALL_DIR/deploy:/env" \
  --entrypoint ocmgr ocmgr:local \
  doctor --init --out /env/.env "${INIT_FLAGS[@]}" --json \
  > "$INSTALL_DIR/deploy/.env.init.json" 2> "$INSTALL_DIR/deploy/.env.init.err"; then
  warn "doctor --init failed:"
  cat "$INSTALL_DIR/deploy/.env.init.err" >&2 || true
  die "doctor --init failed; see $INSTALL_DIR/deploy/.env.init.err"
fi
rm -f "$INSTALL_DIR/deploy/.env.init.err"
[ -f "$INSTALL_DIR/deploy/.env" ] || die "doctor --init reported success but wrote no $INSTALL_DIR/deploy/.env"
chmod 600 "$INSTALL_DIR/deploy/.env"
grep -q '^DATABASE_URL=' "$INSTALL_DIR/deploy/.env" || die "the generated .env has no DATABASE_URL"
grep -q '^POSTGRES_PASSWORD=.\+' "$INSTALL_DIR/deploy/.env" \
  || die "the generated .env has no POSTGRES_PASSWORD; the stack will refuse to start"
step "env:written"

# The host Caddy certifies. OCMGR_PUBLIC_URL was handed to doctor --init above
# (it never overwrites a value somebody chose, but it does replace the loopback
# default it wrote itself, which is what makes adding a domain to an existing
# box work).
if [ -n "$DOMAIN" ]; then
  # `doctor --init` only replaces the loopback default it wrote itself, so on a
  # box installed with `--domain old.example.com` it leaves the old URL where
  # it is — and this branch used to `die` on that, blaming an operator who had
  # done nothing but pass `--domain` twice. The whole point of
  # the fix one line down was that a second `--domain` has to win over the
  # first, and it could not, because the check above it stopped the run before
  # `env_set` was ever called.
  #
  # `--domain X` is somebody saying, on this invocation, that this box is X.
  # So it wins, out loud, over whatever is stored — and the assertion after it
  # is the command that proves it (ADR 0019). Every cookie origin and every
  # OAuth identifier is derived from this line; wrong, it fails silently —
  # sign-in loops with nothing in any log and an agent is handed an audience
  # nobody accepts — so it is checked here rather than discovered later.
  env_set "$INSTALL_DIR/deploy/.env" OCMGR_PUBLIC_URL "https://$DOMAIN"
  grep -qxF "OCMGR_PUBLIC_URL=https://$DOMAIN" "$INSTALL_DIR/deploy/.env" \
    || die "deploy/.env has $(grep '^OCMGR_PUBLIC_URL=' "$INSTALL_DIR/deploy/.env" || echo 'no OCMGR_PUBLIC_URL'), not https://$DOMAIN, and setting it did not take. Edit it to https://$DOMAIN and re-run, or drop --domain."
  # The name Caddy asks Let's Encrypt to certify, and the same bug as the line
  # above one variable along: appended only when the key was absent, so
  # `install.sh --domain new.example.com` on a box installed with
  # `--domain old.example.com` left Caddy certifying the old name. There
  # is no "somebody chose it" case to protect: the URL is https://$DOMAIN, so
  # the host is $DOMAIN. A value that disagrees is replaced, out loud.
  env_set "$INSTALL_DIR/deploy/.env" OCMGR_PUBLIC_HOST "$DOMAIN"
  # And what is in front of it (ADR 0024). `--domain` turns on the `tls`
  # profile, which is exactly one reverse proxy — Caddy — so the hop count is
  # 1. It is written here rather than left to `doctor --init` because only this
  # branch knows a proxy is being started; unset behind one, no client address
  # resolves and every caller in the world shares one unauthenticated
  # rate-limit bucket, which is one key-guessing loop away from 429 for
  # everybody trying to sign in. `doctor`'s trusted_proxy check measures it
  # from outside and names the right number if this one is wrong.
  grep -q '^OCMGR_TRUST_PROXY=' "$INSTALL_DIR/deploy/.env" \
    || printf 'OCMGR_TRUST_PROXY=1\n' >> "$INSTALL_DIR/deploy/.env"
  step "env:domain"
fi
log "check: $(grep -c '=' "$INSTALL_DIR/deploy/.env") variables in deploy/.env"

# ---------------------------------------------------------------------------
# 6. Up. The entrypoint migrates before it serves, so there is no separate
#    migration step to forget on an upgrade.
# ---------------------------------------------------------------------------
log "starting the stack"
"${COMPOSE[@]}" up -d >&2
step "compose:up"

log "waiting for /healthz"
HEALTHY=0
# Up to ten minutes, the compose healthcheck's start period: on an upgrade the
# app migrates before it listens, and an online migration on a large install
# outlasts the four minutes this waited before.
for _ in $(seq 1 300); do
  if curl -fsS --max-time 3 http://127.0.0.1:3000/healthz >/dev/null 2>&1; then HEALTHY=1; break; fi
  sleep 2
done
[ "$HEALTHY" = 1 ] || {
  "${COMPOSE[@]}" logs --tail 50 app >&2 || true
  die "the app never answered /healthz; the last 50 log lines are above"
}
log "check: $(curl -fsS http://127.0.0.1:3000/healthz)"

# With --domain, doctor's public_url, trusted_proxy and agent_auth checks all
# ask https://$DOMAIN from outside — and on a first install Caddy has only just
# started (it waits for the app to be healthy) and is still obtaining the
# certificate, so every one of them failed and the run reported `ok: false`
# on an instance that was fine a few seconds later. Wait for the HTTPS URL the
# way the loop above waits for the local one, bounded; if it never answers,
# carry on and let doctor say which of DNS, the firewall or the certificate it
# is.
if [ -n "$DOMAIN" ]; then
  log "waiting for https://$DOMAIN/healthz (Caddy obtains the certificate on its first start)"
  TLS_READY=0
  for _ in $(seq 1 60); do
    if curl -fsS --max-time 5 "https://$DOMAIN/healthz" >/dev/null 2>&1; then TLS_READY=1; break; fi
    sleep 2
  done
  if [ "$TLS_READY" = 1 ]; then
    log "check: https://$DOMAIN/healthz answers"
    step "tls:ready"
  else
    "${COMPOSE[@]}" logs --tail 30 caddy >&2 || true
    warn "https://$DOMAIN/healthz is not answering yet; the caddy log is above, and doctor's public_url check says what it saw"
  fi
fi

# The events profile, after the app has migrated and therefore after the
# ocmgr_outpost role has a password.
if [ "$WITH_EVENTS" = 1 ]; then
  log "starting the events profile (Outpost, Redis, RabbitMQ)"
  "${EVENTS_COMPOSE[@]}" up -d >&2
  step "events:up"
  # `events-preflight` is a one-shot that exits 0 only when all six secrets are
  # set, and everything else in the profile waits on it — so a running
  # `outpost` container is the proof, and its absence is the diagnosis.
  "${EVENTS_COMPOSE[@]}" ps --status running --services | grep -qx outpost || {
    "${EVENTS_COMPOSE[@]}" logs --tail 30 events-preflight outpost-migrate >&2 || true
    die "the events profile did not come up; the last log lines are above"
  }
  log "check: $("${EVENTS_COMPOSE[@]}" ps --status running --services | tr '\n' ' ')"
fi

# Remember the profiles this install runs (F-self-hosting-2). Compose reads
# COMPOSE_PROFILES from deploy/.env, so a later plain
# `docker compose -f deploy/docker-compose.yml up -d` (what Configuration,
# Backups and Restore tell an operator to run) recreates Caddy and Outpost
# too, instead of leaving them on the old settings. Written only now, after the
# events profile has started in its safe order, and only when a profile is on.
PROFILES=()
[ -n "$DOMAIN" ] && PROFILES+=(tls)
[ "$WITH_EVENTS" = 1 ] && PROFILES+=(events)
if [ "${#PROFILES[@]}" -gt 0 ]; then
  PROFILE_LIST="$(IFS=,; echo "${PROFILES[*]}")"
  env_set "$INSTALL_DIR/deploy/.env" COMPOSE_PROFILES "$PROFILE_LIST"
  log "check: deploy/.env has COMPOSE_PROFILES=$PROFILE_LIST"
fi

log "running doctor"
# A per-run file, not a fixed /tmp path: a second run whose redirect failed
# would otherwise read the first run's report and call a broken instance fine.
DOCTOR_FILE="$(mktemp -t ocmgr-doctor.XXXXXX)"
trap 'rm -f "$DOCTOR_FILE"' EXIT
DOCTOR_OK=1
"${COMPOSE[@]}" exec -T app ocmgr doctor --json > "$DOCTOR_FILE" 2>/dev/null || DOCTOR_OK=0
python3 - "$DOCTOR_FILE" <<'PY' || DOCTOR_OK=0
import json, sys
try:
    with open(sys.argv[1]) as report:
        result = json.load(report)
except (OSError, ValueError):
    sys.exit(1)
sys.exit(0 if isinstance(result, dict) and result.get("ok") is True else 1)
PY
if [ "$DOCTOR_OK" = 0 ]; then
  warn "doctor reported failures:"
  "${COMPOSE[@]}" exec -T app ocmgr doctor >&2 || true
fi

# ---------------------------------------------------------------------------
# 7. What to do next. Nothing below writes anything; creating the workspace and
#    the first API key is the operator's decision, and the key is printed once.
# ---------------------------------------------------------------------------
BASE_URL="http://127.0.0.1:3000"
[ -n "$DOMAIN" ] && BASE_URL="https://$DOMAIN"

if [ "$JSON" = 1 ]; then
  python3 - "$INSTALL_DIR" "$REVISION" "$BASE_URL" "$DOCTOR_OK" "${STEPS_DONE[*]}" "$DOCTOR_FILE" "$WITH_EVENTS" <<'PY'
import json, sys
install_dir, revision, base_url, doctor_ok, steps, doctor_file, with_events = sys.argv[1:8]
try:
    # Read whatever doctor wrote whether or not it passed: `doctor --json`
    # exits non-zero when a check failed but still prints the whole report,
    # and the failed checks' hints are exactly what the caller needs then.
    doctor = json.load(open(doctor_file))
except (OSError, ValueError):
    # No report, or a truncated one, is "we could not read it", not a stack
    # trace on the last line of an install.
    doctor = None
print(json.dumps({
    "ok": doctor_ok == '1',
    "directory": install_dir,
    "revision": revision,
    "url": base_url,
    "events": with_events == '1',
    "steps": steps.split(),
    "doctor": doctor,
    "next_steps": [
        {"what_to_say": f"cd {install_dir} && docker compose -f deploy/docker-compose.yml exec app ocmgr workspace create --name \"<your community>\" --json"},
        {"what_to_say": "Put the printed id in OCMGR_WORKSPACE in deploy/.env, then `docker compose -f deploy/docker-compose.yml up -d` to pick it up."},
        {"what_to_say": "docker compose -f deploy/docker-compose.yml exec app ocmgr apikey create --name \"first\" --scopes read,write --json  # the token is printed once"},
        {"what_to_say": "docker compose -f deploy/docker-compose.yml exec app ocmgr admin user create --email <your-address> --json  # prints signInUrl; nobody can invite the first owner, so this is the only way into the web UI"},
        {"human_url": "https://github.com/settings/tokens/new?scopes=read:org,read:user,user:email,public_repo&description=ocmgr",
         "what_to_say": "Create a GitHub token with read:org, read:user, user:email and public_repo, put it in GITHUB_TOKEN in deploy/.env, and restart."},
        {"human_url": "https://api.slack.com/apps",
         "what_to_say": "Create a Slack app from deploy/slack-manifest.yaml, install it, and put the xoxb- token in SLACK_BOT_TOKEN in deploy/.env."},
        {"what_to_say": "Set up the second copy (ADR 0014). `age-keygen -pq -o backup-key.txt` (age 1.3 or later) somewhere that is NOT this machine; put the age1pq1... PUBLIC half in OCMGR_BACKUP_PUBKEY in deploy/.env, and the bucket in OCMGR_BACKUP_S3_URL / _ENDPOINT / _REGION with AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY. Follow deploy/.env.example to generate a separate Ed25519 key. Set OCMGR_BACKUP_SIGNING_KEY on the backup writer and OCMGR_BACKUP_VERIFY_KEYS on the restore runner. Restart, run `docker compose -f deploy/docker-compose.yml exec app ocmgr backup --json` to take the first full backup, then check backup_target with `ocmgr doctor --json`. Keep the age private key off this machine: it is what turns a dump back into a database, and an instance holding the key to its own backups is one compromise away from both."},
        {"what_to_say": "Nothing to schedule: the worker inside the app container takes the whole database at 03:00 and a decisions-only dump hourly. `docker compose -f deploy/docker-compose.yml exec app ocmgr jobs status --json | jq .backups` is when it last ran."},
    ],
}, indent=2))
PY
else
  cat >&2 <<NEXT

ocmgr is up at ${BASE_URL} (revision ${REVISION}, ${INSTALL_DIR}).

Next, in ${INSTALL_DIR}:

  1. Create the workspace and remember its id:
       docker compose -f deploy/docker-compose.yml exec app \\
         ocmgr workspace create --name "<your community>" --json
     Put the id in OCMGR_WORKSPACE in deploy/.env and re-run
     \`docker compose -f deploy/docker-compose.yml up -d\`.

  2. Issue the first API key (the token is printed exactly once):
       docker compose -f deploy/docker-compose.yml exec app \\
         ocmgr apikey create --name "first" --scopes read,write --json

  3. Make yourself the first owner, so you can sign in to the web UI. Nobody
     can invite the first owner, so this is the only way in:
       docker compose -f deploy/docker-compose.yml exec app \\
         ocmgr admin user create --email <your-address> --json
     It prints a single-use \`signInUrl\`; with SMTP_URL set it is emailed
     instead. Everybody after you is invited from Settings -> Members.

     Before you invite anyone, put SMTP_URL in deploy/.env
     (smtp://user:password@host:587 at whichever provider you already use:
     Google Workspace, Microsoft 365, SES, Postmark, Resend) and restart.
     Without it every invitation lands in the server log instead of the
     invitee's inbox, and only you can read the log.

  4. Connect a source. \`ocmgr connection setup github\` and
     \`… setup slack\` print the vendor page to visit and what to do there.

  5. Set up the second copy (ADR 0014). The database and this machine are the
     same copy; a backup is the one somewhere else.
       age-keygen -pq -o backup-key.txt      # NOT on this machine; age 1.3+
     Put the \`age1pq1…\` PUBLIC half in OCMGR_BACKUP_PUBKEY and a bucket in
     OCMGR_BACKUP_S3_URL (plus _ENDPOINT, _REGION and the AWS_* keys) in
     deploy/.env. Follow deploy/.env.example to generate a separate Ed25519 key.
     Set OCMGR_BACKUP_SIGNING_KEY on the backup writer and
     OCMGR_BACKUP_VERIFY_KEYS on the restore runner.
     Restart and take the first full backup:
       docker compose -f deploy/docker-compose.yml exec app ocmgr backup --json
     Check backup_target with the Doctor command below. Keep the age
     private key in a password manager off this box for as long as you keep the dumps.
     There is nothing to schedule — the worker takes the whole database at
     03:00 and a decisions-only dump hourly.

  Health:  curl -s ${BASE_URL}/healthz
  Doctor:  docker compose -f deploy/docker-compose.yml exec app ocmgr doctor
  Backups: docker compose -f deploy/docker-compose.yml exec app ocmgr jobs status --json | jq .backups
NEXT
fi

[ "$DOCTOR_OK" = 1 ] || exit 1
