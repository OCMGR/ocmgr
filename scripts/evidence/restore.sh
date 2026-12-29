#!/usr/bin/env bash
# The assertions are JavaScript in single quotes on purpose.
# shellcheck disable=SC2016
# The proof that the backups are backups (ADR 0014; was restore-test.yml).
#
#   bash scripts/evidence/restore.sh [image]
#
# A dump taken by the shipped image, encrypted to an age key, uploaded to a
# bucket and pulled down again is still the database it came from. It asks the
# whole question because the failure modes of a backup only appear when
# somebody tries: a client that cannot read past row-level security, a dump
# that drops every grant, a manifest describing a moment the dump was not taken
# in. The dump is taken by a login role that can only become the backup role
# (migration 0042), as on a managed Postgres. The bucket is an S3 server that
# lives for the length of the run; no real backup is touched.
#
# Writes restore-test-result.json (the allowlisted compliance record,
# scripts/restore-evidence.py) to the evidence directory whether it passed or
# not, because the failing run is the one somebody needs to read.

# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TAG=${1:-ocmgr:evidence-$(docker info --format '{{.Architecture}}' | sed 's/x86_64/amd64/;s/aarch64/arm64/')}
docker image inspect "$TAG" > /dev/null 2>&1 || fail "no image $TAG; run image.sh first"
# The same S3 server the backup suites use (packages/cli/test/minio.ts;
# test/minio-image.test.ts checks both pins match).
S3_IMAGE=docker.io/rustfs/rustfs:1.0.0@sha256:8cc9801755448b71a786705ce76692c77e14936cccd87cf2fc31842e58f4d1ff
NET=ocmgr-$RUN_ID-restore-net
DB=ocmgr-$RUN_ID-restore-db
S3=ocmgr-$RUN_ID-restore-s3
WORK=$(mktemp -d "${TMPDIR:-/tmp}/ocmgr-restore.XXXXXX")
VERIFY_OUTCOME=''

cleanup() {
  status=$?
  # The compliance record, from whatever the run got as far as.
  VERIFY_OUTCOME="$VERIFY_OUTCOME" OCMGR_EVIDENCE_COMMIT=$(git -C "$ROOT" rev-parse HEAD) \
    python3 "$ROOT/scripts/restore-evidence.py" "$WORK/backup.json" "$WORK/restore-test.json" \
    "$OUT/restore-test-result.json" || log "could not write restore-test-result.json"
  for f in backup.json decisions-backup.json restore-test.json stats.json; do
    [ -f "$WORK/$f" ] && cp "$WORK/$f" "$OUT/restore-$f"
  done
  if [ "$status" -ne 0 ]; then
    for c in "$DB" "$S3"; do
      keep_output "$c.log" docker logs --tail 100 "$c"
    done
  fi
  docker rm -fv "$DB" "$S3" > /dev/null 2>&1 || true
  docker network rm "$NET" > /dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT
need python3

section "a database and a bucket"
pw=$(random_hex 24)
AWS_ACCESS_KEY_ID=$(random_hex 12)
AWS_SECRET_ACCESS_KEY=$(random_hex 24)
OCMGR_MASTER_KEYS="restore-proof:$(openssl rand -base64 32)"
DATABASE_URL="postgres://ocmgr:$pw@$DB:5432/ocmgr"
OCMGR_WORKSPACE=''
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY OCMGR_MASTER_KEYS DATABASE_URL OCMGR_WORKSPACE
s3port=$(free_port)

docker network create "$NET" > /dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=ocmgr -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=ocmgr \
  --tmpfs /var/lib/postgresql/data:rw,size=4g \
  -e POSTGRES_INITDB_ARGS='--encoding=UTF8 --locale=C' \
  "$POSTGRES_IMAGE" > /dev/null
# Published on loopback only for the bucket request below.
docker run -d --name "$S3" --network "$NET" -p "127.0.0.1:$s3port:9000" \
  -e RUSTFS_ACCESS_KEY="$AWS_ACCESS_KEY_ID" -e RUSTFS_SECRET_KEY="$AWS_SECRET_ACCESS_KEY" \
  "$S3_IMAGE" > /dev/null
wait_for_postgres "$DB"

# Ready means the S3 layer refuses a wrong signature with 403; /health can say
# 200 a second before the next request gets 503.
code=''
for _ in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT --aws-sigv4 aws:amz:us-east-1:s3 \
    --user "$AWS_ACCESS_KEY_ID:not-the-secret" "http://127.0.0.1:$s3port/ocmgr-backups" || true)
  [ "$code" = 403 ] && break
  sleep 2
done
[ "$code" = 403 ] || fail "the S3 server did not refuse a wrong signature with 403 (last answer: ${code:-none})"
# ocmgr never creates a bucket, so the harness does, with curl's own SigV4: a
# second implementation the server has to agree with first.
curl -sSf --retry 10 --retry-all-errors --retry-delay 2 \
  --aws-sigv4 aws:amz:us-east-1:s3 --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  -X PUT "http://127.0.0.1:$s3port/ocmgr-backups"

section "migrate and seed a community"
# An empty database restores perfectly and proves nothing.
run() { docker run --rm --network "$NET" -e DATABASE_URL -e OCMGR_WORKSPACE -e OCMGR_MASTER_KEYS \
  -v "$ROOT/deploy/ci:/fixture:ro" "$TAG" "$@"; }
run migrate --json > /dev/null
run workspace create --name "restore test" --json > "$WORK/ws.json"
OCMGR_WORKSPACE=$(jsfield "$WORK/ws.json" 'r.id')
run connection create --kind csv --name seed \
  --config '{"path":"/fixture/contacts.csv","mapping":"commonroom-upload"}' --json > "$WORK/conn.json"
run ingest "$(jsfield "$WORK/conn.json" 'r.id')" --json > /dev/null
# A synthetic credential makes a real workspace key and encrypted canary.
run connection create --kind github --name vault-proof --config '{"org":"restore-fixture"}' \
  --secret token=synthetic-restore-fixture --json > /dev/null
run match --all --json > /dev/null
run profiles rebuild --json > /dev/null
run stats --json > "$WORK/stats.json"

section "a plain login role that can only become the backup role"
# Read from packages/db/src/tenant.ts so this, the CLI and migration 0042 name
# the same role (test/db-roles.test.ts fails if this stops finding one).
backup_role=$(sed -n "s/^export const BACKUP_ROLE = '\(.*\)';$/\1/p" "$ROOT/packages/db/src/tenant.ts")
[ -n "$backup_role" ] || fail "no BACKUP_ROLE in packages/db/src/tenant.ts"
dumppw=$(random_hex 24)
DUMPER_URL="postgres://ocmgr_dumper:$dumppw@$DB:5432/ocmgr"
docker exec -e PGPASSWORD="$pw" "$DB" psql -q -v ON_ERROR_STOP=1 -U ocmgr -d ocmgr -c "
  drop role if exists ocmgr_dumper;
  create role ocmgr_dumper login password '$dumppw' nosuperuser nobypassrls nocreatedb;
  grant connect on database ocmgr to ocmgr_dumper;
  grant $backup_role to ocmgr_dumper with inherit false, set true;" > /dev/null
# Both halves of the boundary: nothing without the role, every row with it.
if docker exec -e PGPASSWORD="$dumppw" "$DB" psql -v ON_ERROR_STOP=1 -U ocmgr_dumper -d ocmgr \
  -tAc 'select count(*) from members' > /dev/null 2>&1; then
  fail "ocmgr_dumper can read members on its own; the boundary is not there"
fi
n=$(docker exec -e PGPASSWORD="$dumppw" "$DB" psql -v ON_ERROR_STOP=1 -U ocmgr_dumper -d ocmgr \
  -qtAc "set role $backup_role; select count(*) from members")
[ "$n" -gt 0 ] || fail "the backup role read $n members"

section "a key pair, and a backup that leaves the machine"
# Made by the image's own age, so two builds of age cannot agree by accident.
docker run --rm --entrypoint age-keygen "$TAG" -pq 2> /dev/null > "$WORK/backup-key.txt"
OCMGR_BACKUP_PUBKEY=$(grep -o 'age1[0-9a-z]*' "$WORK/backup-key.txt" | head -1)
OCMGR_BACKUP_PRIVKEY=$(grep '^AGE-SECRET-KEY' "$WORK/backup-key.txt")
export OCMGR_BACKUP_PUBKEY OCMGR_BACKUP_PRIVKEY
# Use an ephemeral signer for both archives. Only the verification key reaches restore.
OCMGR_BACKUP_SIGNING_KEY=$(node -e '
  const { privateKey } = require("node:crypto").generateKeyPairSync("ed25519");
  process.stdout.write(privateKey.export({format: "der", type: "pkcs8"}).toString("base64"));
')
export OCMGR_BACKUP_SIGNING_KEY
OCMGR_BACKUP_VERIFY_KEYS=$(node -e '
  const key = Buffer.from(process.env.OCMGR_BACKUP_SIGNING_KEY, "base64");
  const publicKey = require("node:crypto").createPublicKey({key, format: "der", type: "pkcs8"});
  process.stdout.write(publicKey.export({format: "der", type: "spki"}).toString("base64"));
')
export OCMGR_BACKUP_VERIFY_KEYS
s3() { docker run --rm --network "$NET" \
  -e OCMGR_BACKUP_S3_URL=s3://ocmgr-backups/nightly -e "OCMGR_BACKUP_S3_ENDPOINT=http://$S3:9000" \
  -e OCMGR_BACKUP_S3_REGION=us-east-1 -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY "$@"; }
# DUMPER_URL: the backup is taken by the role that can read nothing on its own.
s3 -e DATABASE_URL="$DUMPER_URL" -e OCMGR_BACKUP_PUBKEY -e OCMGR_BACKUP_SIGNING_KEY "$TAG" backup --json > "$WORK/backup.json"
jsassert "$WORK/backup.json" '
  const m = r.manifest;
  assert.equal(m.encrypted, true, "the dump is not encrypted");
  assert.equal(m.snapshot, true, "row counts not taken in the dump snapshot");
  assert.equal(m.remote?.verified, true);
  assert.equal(m.version, 3);
  assert.equal(m.signature?.algorithm, "ed25519");
  // Non-zero: the dumping role really read past row-level security.
  assert.ok(m.rows.members > 0); assert.ok(m.rows.workspace_keys > 0 && m.rows.vault_canary > 0);
'

section "an hourly archive after an authored change"
# A row absent from the nightly makes this an overlay proof.
run tags create "After nightly" --json > /dev/null
s3 -e DATABASE_URL="$DUMPER_URL" -e OCMGR_BACKUP_PUBKEY -e OCMGR_BACKUP_SIGNING_KEY "$TAG" backup --decisions --json > "$WORK/decisions-backup.json"
NIGHTLY_TAGS=$(jsfield "$WORK/backup.json" 'r.manifest.rows.tags') jsassert "$WORK/decisions-backup.json" '
  const m = r.manifest;
  assert.equal(m.encrypted, true); assert.equal(m.snapshot, true);
  assert.ok(m.onlyTables?.includes("tags"));
  assert.equal(m.rows.tags, Number(process.env.NIGHTLY_TAGS) + 1);
  assert.equal(m.remote?.verified, true);
  assert.equal(m.version, 3);
  assert.equal(m.signature?.algorithm, "ed25519");
'
DECISIONS_ARCHIVE="s3://ocmgr-backups/$(jsfield "$WORK/decisions-backup.json" 'r.manifest.remote.key')"

section "restore it from the bucket and check it"
# Nothing local is used: the dump comes back out of the bucket.
VERIFY_OUTCOME=failure
s3 -e DATABASE_URL -e OCMGR_BACKUP_PRIVKEY -e OCMGR_BACKUP_VERIFY_KEYS -e OCMGR_MASTER_KEYS -e OCMGR_BACKUP_DIR=/nonexistent \
  "$TAG" restore-test --decisions "$DECISIONS_ARCHIVE" --json > "$WORK/restore-test.json" || true
jsassert "$WORK/restore-test.json" '
  for (const c of r.checks) console.error(`${c.ok ? "ok" : "FAILED"}  ${c.name}  ${c.detail}`);
  const names = new Set(r.checks.map((c) => c.name));
  for (const n of ["migrations", "row_counts", "rls", "tenant_read", "vault", "decisions"]) assert.ok(names.has(n), `${n} did not run`);
  const tags = (r.decisions?.tables ?? []).find((t) => t.table === "tags");
  assert.equal(tags?.inserted, 1, "the post-nightly tag was not restored");
  assert.ok(r.checks.some((c) => c.name === "vault" && c.status === "ok" && c.ok === true), "the restored vault was not verified");
  assert.equal(r.authenticated, true, "the signature was not checked");
  assert.equal(r.decisions?.authenticated, true, "the hourly signature was not checked");
  assert.equal(r.ok, true);
'
VERIFY_OUTCOME=success

section "refuse both archives when another key signed them"
# The success above would look the same if nothing were checked.
OCMGR_BACKUP_VERIFY_KEYS=$(node -e '
  const { publicKey } = require("node:crypto").generateKeyPairSync("ed25519");
  process.stdout.write(publicKey.export({format: "der", type: "spki"}).toString("base64"));
')
refused() { # <name> <ocmgr arguments...>
  local name=$1
  shift
  if s3 -e DATABASE_URL -e OCMGR_BACKUP_PRIVKEY -e OCMGR_BACKUP_VERIFY_KEYS -e OCMGR_MASTER_KEYS \
    "$TAG" "$@" --json > "$WORK/refused.json" 2> "$WORK/refused.err"; then
    fail "the $name archive was accepted from an untrusted signer"
  fi
  grep -q 'not signed by a trusted key' "$WORK/refused.err" ||
    fail "the $name archive was refused for another reason: $(tail -c 500 "$WORK/refused.err")"
}
refused nightly restore-test --dry-run
refused hourly restore "$DECISIONS_ARCHIVE" --decisions --dry-run --into "$DATABASE_URL"
log ""
log "restore: ok"
