#!/usr/bin/env bash
# The assertions are JavaScript in single quotes on purpose.
# shellcheck disable=SC2016
# The image, proved on one architecture (was image-multiarch.yml and the build
# job of selfhost.yml, ADR 0055).
#
#   bash scripts/evidence/image.sh <amd64|arm64> [tag]
#
# `sharp` resolves to a prebuilt `@img/sharp-linux-<arch>` binary at install
# time, so an image can install cleanly for one architecture and fail the first
# time it decodes an avatar on the other. So this builds the image for the
# architecture asked for (the workstation's own natively, the other under
# Docker's emulation), checks it really is that architecture, and then runs
# the avatar step end to end: a one-row CSV whose avatar is served by a second
# container, ingested, then `avatars hash --dry-run`, which fetches, decodes
# through sharp and hashes without writing.
#
# On the native architecture it also checks what selfhost.yml's build job did:
# the image runs as a non-root user, has no `.env` baked in, the events image
# starts its egress proxy under deny, and (when `syft` is installed) writes a
# CycloneDX SBOM beside the other evidence.
#
# Leaves the image tagged `<tag>` (default `ocmgr:evidence-<arch>`) for the
# restore run to reuse.

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ARCH=${1:?usage: image.sh <amd64|arm64> [tag]}
case "$ARCH" in amd64 | arm64) ;; *) fail "unknown architecture $ARCH" ;; esac
TAG=${2:-ocmgr:evidence-$ARCH}
NATIVE=$(docker info --format '{{.Architecture}}')
case "$NATIVE" in x86_64) NATIVE=amd64 ;; aarch64) NATIVE=arm64 ;; esac
REVISION=$(git -C "$ROOT" rev-parse HEAD)
VERSION=${OCMGR_EVIDENCE_VERSION:-$REVISION}

# RFC 7534 reserves 192.175.48.0/24 for AS112, so nothing legitimately routes
# there, but unlike RFC 1918 and the TEST-NETs it is not a range the avatar
# fetcher's SSRF guard refuses (packages/engine/src/avatars.ts). Giving the
# fixture a public-range address exercises the guard as it ships rather than
# switching it off for the test. deploy/ci/contacts.csv names this address.
SUBNET=192.175.48.0/24
FIXTURE_IP=192.175.48.10
PYTHON_IMAGE=python:3.13-alpine@sha256:7415fbc3c9e4979cc717d92377ab2bc7b2b4a2af1ac03cc52b5f3f88efedaf3a
NET=ocmgr-$RUN_ID-$ARCH-net
DB=ocmgr-$RUN_ID-$ARCH-db
AVATARS=ocmgr-$RUN_ID-$ARCH-avatars
APP=ocmgr-$RUN_ID-$ARCH-app
BACKUPS=ocmgr-$RUN_ID-$ARCH-backups
WORK=$(mktemp -d "${TMPDIR:-/tmp}/ocmgr-image.XXXXXX")

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker ps -a --filter "name=ocmgr-$RUN_ID-$ARCH" >&2 || true
    for c in "$APP" "$DB" "$AVATARS"; do
      log "--- $c"
      docker logs --tail 100 "$c" 2>&1 | sed 's/^/  /' >&2 || true
    done
  fi
  docker rm -fv "$APP" "$DB" "$AVATARS" > /dev/null 2>&1 || true
  docker volume rm "$BACKUPS" > /dev/null 2>&1 || true
  docker network rm "$NET" > /dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

section "build $TAG for linux/$ARCH (host is $NATIVE)"
build() {
  docker buildx build --platform "linux/$ARCH" --load -t "$TAG" \
    --build-arg "OCMGR_VERSION=$VERSION" --build-arg "OCMGR_REVISION=$REVISION" "$ROOT"
}
started=$(date +%s)
# One retry, for the emulated leg's slow npm attestation fetches (a timed-out
# install is a network path failing, not a broken image). A broken image fails
# twice, and the retry is reported.
if ! build; then
  log "the linux/$ARCH build failed once; retrying"
  echo "retried" > "$OUT/image-$ARCH-retry.txt"
  build
fi
log "built in $(($(date +%s) - started))s"

section "the image is really $ARCH"
got=$(docker image inspect "$TAG" --format '{{.Architecture}}')
[ "$got" = "$ARCH" ] || fail "built linux/$ARCH but the image is $got"

section "the image carries its provenance"
docker image inspect "$TAG" --format '{{json .Config.Labels}}' > "$WORK/labels.json"
REVISION="$REVISION" jsassert "$WORK/labels.json" '
  const want = {
    "org.opencontainers.image.title": "Datum",
    "org.opencontainers.image.source": "https://github.com/OCMGR/ocmgr",
    "org.opencontainers.image.url": "https://ocmgr.com",
    "org.opencontainers.image.licenses": "Apache-2.0",
  };
  for (const [k, v] of Object.entries(want)) assert.equal(r[k], v, k);
  assert.ok(r["org.opencontainers.image.description"], "no description label");
  assert.equal(r["org.opencontainers.image.revision"], process.env.REVISION);
  assert.ok(!["", "0.0.0-dev", undefined].includes(r["org.opencontainers.image.version"]));
'

section "sharp loads and encodes"
docker run --rm --entrypoint sh "$TAG" -c '
  cd /app/packages/engine && node --input-type=module -e "
    const sharp = (await import(\"sharp\")).default;
    const png = await sharp({create:{width:16,height:16,channels:3,background:{r:1,g:2,b:3}}}).png().toBuffer();
    if (png.length < 50) throw new Error(\"sharp produced nothing\");
    console.log(\"sharp\", sharp.versions.vips, png.length, \"bytes\");
  "'

section "pg_dump and age are in the image, at the server's major"
# pg_dump refuses to dump a server newer than itself, so a client that fell
# back to Debian's 15 is a nightly backup that never runs (ADR 0014).
server_major=$(printf '%s' "$POSTGRES_IMAGE" | sed -E 's/^postgres:([0-9]+).*/\1/')
pgdump=$(docker run --rm --entrypoint pg_dump "$TAG" --version)
docker run --rm --entrypoint pg_restore "$TAG" --version > /dev/null
agev=$(docker run --rm --entrypoint age "$TAG" --version)
log "$pgdump; age $agev"
got=$(printf '%s' "$pgdump" | sed -E 's/.* ([0-9]+)\.[0-9]+.*/\1/')
[ "$got" -ge "$server_major" ] || fail "pg_dump is $got and the stack runs postgres $server_major"
[ -n "$agev" ] || fail "age printed no version"

if [ "$ARCH" = "$NATIVE" ]; then
  section "the image runs as a non-root user"
  uid=$(docker run --rm --entrypoint id "$TAG" -u)
  [ "$uid" != 0 ] || fail "the image runs as root"

  section "no .env baked into the image"
  # apps/, packages/ and fixtures/ are copied wholesale, so a developer's
  # apps/api/.env is the realistic leak; search the whole filesystem.
  found=$(docker run --rm --entrypoint sh "$TAG" -c \
    'find / -xdev \( -name ".env" -o -name ".env.*" \) ! -name "*.example" 2>/dev/null || true')
  [ -z "$found" ] || fail "these .env files are inside the image: $found"

  section "the events image starts its egress proxy under deny"
  docker build -f "$ROOT/deploy/events/Dockerfile.outpost" -t "ocmgr-outpost:evidence" "$ROOT"
  sh "$ROOT/deploy/events/smoke-image.sh" ocmgr-outpost:evidence

  if command -v syft > /dev/null 2>&1; then
    section "inventory the image (SBOM)"
    syft scan "docker:$TAG" -o "cyclonedx-json=$OUT/image-sbom.cdx.json"
  else
    log "syft is not installed; no SBOM this run (brew install syft)"
  fi
fi

section "a network, a database and an avatar host"
pw=$(random_hex 24)
DATABASE_URL="postgres://ocmgr:$pw@$DB:5432/ocmgr"
export DATABASE_URL
docker network create --subnet "$SUBNET" "$NET" > /dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=ocmgr -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=ocmgr \
  --tmpfs /var/lib/postgresql/data:rw,size=4g \
  -e POSTGRES_INITDB_ARGS='--encoding=UTF8 --locale=C' \
  "$POSTGRES_IMAGE" > /dev/null
# The host's own architecture: it only serves 3 KB of PNG.
docker run -d --name "$AVATARS" --network "$NET" --ip "$FIXTURE_IP" \
  -v "$ROOT/deploy/ci:/srv:ro" -w /srv "$PYTHON_IMAGE" python3 -m http.server 8000 > /dev/null
wait_for_postgres "$DB"
# An avatar that 404s is recorded as `unavailable`, a successful run with
# `hashed: 0`, so the fixture has to answer first.
code=''
for _ in $(seq 1 30); do
  if code=$(docker run --rm --network "$NET" --entrypoint node "$TAG" \
    -e "fetch('http://$FIXTURE_IP:8000/avatar.png', {signal: AbortSignal.timeout(2000)}).then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"); then
    break
  fi
  sleep 2
done
[ "$code" = 200 ] || fail "avatar fixture never became ready"

section "migrate, and one identity with an avatar"
run() { docker run --rm --network "$NET" -e DATABASE_URL -e OCMGR_WORKSPACE \
  -v "$ROOT/deploy/ci:/fixture:ro" "$TAG" "$@"; }
OCMGR_WORKSPACE=''
export OCMGR_WORKSPACE
run migrate --json > /dev/null
run workspace create --name "sharp probe $ARCH" --json > "$WORK/ws.json"
OCMGR_WORKSPACE=$(jsfield "$WORK/ws.json" 'r.id')
run connection create --kind csv --name ci-avatars \
  --config '{"path":"/fixture/contacts.csv","mapping":"commonroom-upload"}' --json > "$WORK/conn.json"
run ingest "$(jsfield "$WORK/conn.json" 'r.id')" --json > "$WORK/ingest.json"
jsassert "$WORK/ingest.json" 'assert.equal(r.identitiesCreated, 1); assert.equal(r.done, true);'

section "avatars hash --dry-run reports hashed 1"
run avatars hash --dry-run --json > "$WORK/avatars.json"
# `hashed` only moves after sharp decoded the bytes into the dHash grid; the
# others rule out the ways it can be 0 and still look fine.
jsassert "$WORK/avatars.json" '
  assert.equal(r.candidates, 1); assert.equal(r.fetched, 1);
  assert.equal(r.unavailable, 0); assert.equal(r.undecodable, 0);
  assert.equal(r.placeholders, 0); assert.equal(r.hashed, 1);
  assert.deepEqual(r.byKind, { photo: 1 }); assert.equal(r.dryRun, true);
'

section "backup, encrypted, and restore-test in the image"
docker run --rm --entrypoint age-keygen "$TAG" -pq 2> /dev/null > "$WORK/backup-key.txt"
pub=$(grep -o 'age1[0-9a-z]*' "$WORK/backup-key.txt" | head -1)
sec=$(grep '^AGE-SECRET-KEY' "$WORK/backup-key.txt")
# The image's age must make post-quantum keys: Debian's 1.1 cannot.
case "$pub" in age1pq1*) ;; *) fail "the image's age-keygen -pq made a classic key: $(docker run --rm --entrypoint age "$TAG" --version)" ;; esac
docker run --rm --network "$NET" -e DATABASE_URL -e OCMGR_BACKUP_PUBKEY="$pub" \
  -v "$BACKUPS:/data" "$TAG" backup --json > "$WORK/backup.json"
jsassert "$WORK/backup.json" '
  assert.equal(r.manifest.encrypted, true); assert.ok(r.manifest.bytes > 0);
  assert.ok(r.path.endsWith(".dump.age"));
'
docker run --rm --network "$NET" -e DATABASE_URL -e OCMGR_BACKUP_PRIVKEY="$sec" \
  -v "$BACKUPS:/data" "$TAG" restore-test --json > "$WORK/restore-test.json"
jsassert "$WORK/restore-test.json" '
  for (const c of r.checks) console.error(`${c.ok ? "ok" : "FAILED"}  ${c.name}  ${c.detail}`);
  assert.equal(r.ok, true);
'

section "HEALTHCHECK goes healthy"
# HEALTHCHECK is a Dockerfile directive, so let the daemon run it.
docker run -d --name "$APP" --network "$NET" -e DATABASE_URL \
  --entrypoint /usr/bin/tini "$TAG" \
  -- /usr/local/bin/ocmgr-entrypoint serve --port 3000 --host 0.0.0.0 > /dev/null
status=unknown
for _ in $(seq 1 40); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$APP" 2> /dev/null || echo gone)
  case "$status" in healthy | unhealthy | gone) break ;; esac
  sleep 5
done
[ "$status" = healthy ] || fail "HEALTHCHECK never went healthy ($status)"

section "doctor --json"
docker exec "$APP" ocmgr doctor --json > "$WORK/doctor.json"
jsassert "$WORK/doctor.json" '
  for (const c of r.checks) console.error(`${c.status.padEnd(8)} ${c.name.padEnd(16)} ${c.detail}`);
  const failed = r.checks.filter((c) => c.status === "failed");
  assert.deepEqual(failed.map((c) => c.name), []);
  const ran = new Set(r.checks.filter((c) => c.status === "ok").map((c) => c.name));
  for (const name of ["postgres", "extensions", "migrations", "app_role", "rls"]) assert.ok(ran.has(name), `${name} did not run`);
'

echo "{\"arch\":\"$ARCH\",\"native\":$([ "$ARCH" = "$NATIVE" ] && echo true || echo false),\"revision\":\"$REVISION\",\"ok\":true}" > "$OUT/image-$ARCH.json"
log ""
log "image $ARCH: ok"
