---
name: deploy-local
description: Bring the Datum compose stack up on this machine — Postgres plus the app, one .env, port 3000 — and prove it works end to end. Use when the user wants to run, try, install or test Datum locally, on their laptop, or with docker compose.
---

# Run Datum on this machine

Everything is two containers and one `.env`. Each step has a check; run it, and
stop if it fails.

## Step 0 — Docker

```sh
docker compose version && docker info --format '{{.MemTotal}}'
```

**Check**: a compose version prints, and `docker info` does not error (if it
does, Docker Desktop or the daemon is not running — start it). Memory under
about 2 GB will make the image build fail; raise it in Docker Desktop's
settings.

## Step 1 — the checkout

If the user is already in a Datum checkout, use it. Otherwise:

```sh
git clone https://github.com/OCMGR/ocmgr.git && cd ocmgr
```

**Check**: `test -f deploy/docker-compose.yml && git rev-parse --short HEAD`.

## Step 2 — build the image

```sh
docker build -t ocmgr:local .
```

**Check**: `docker image inspect ocmgr:local --format '{{.Id}}'` prints a
digest. First build is a few minutes; later ones are seconds.

## Step 3 — the .env

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/deploy:/env" --entrypoint ocmgr ocmgr:local \
  doctor --init --out /env/.env --json
```

Keep the `--user` flag: the image runs as uid 1000 and `deploy/` belongs to
whoever cloned the repo, so on Linux without it the write fails with `EACCES`.

**Check**: `grep -c '^[A-Z]' deploy/.env` is greater than 0, and the JSON's
`nextSteps` array is what you tell the user next. This is safe to re-run: it
adds variables it does not find and never rewrites one that is already set.

`deploy/.env` is gitignored and excluded from the Docker build context. Never
commit it, never paste its contents into a message, and never read the generated
password back to the user unless they ask.

## Step 4 — up

```sh
docker compose -f deploy/docker-compose.yml up -d
```

**Check**:

```sh
docker compose -f deploy/docker-compose.yml ps
```

both services `running`, `db` `healthy`. Then, retrying for up to a minute
because the app migrates before it serves:

```sh
until curl -fsS localhost:3000/healthz; do sleep 2; done
```

**Check**: `{"status":"ok","database":"ok",…}`. If it never comes,
`docker compose -f deploy/docker-compose.yml logs app` — a migration failure
looks like a crash loop and the log names the migration.

## Step 5 — doctor

```sh
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
```

**Check**: `"ok": true`. Skipped checks are fine — no public URL and no
connector tokens is the normal state of a laptop install. Any `"status":
"failed"` carries a `hint` and a `docs_url`; act on those before continuing.

## Step 6 — a workspace and a key

```sh
docker compose -f deploy/docker-compose.yml exec -T app \
  ocmgr workspace create --name "<the community>" --json
```

**Check**: an `id` in the output. Write it into `deploy/.env` as
`OCMGR_WORKSPACE=<id>` and `docker compose -f deploy/docker-compose.yml up -d`
to pick it up; check with `… exec -T app printenv OCMGR_WORKSPACE`.

```sh
docker compose -f deploy/docker-compose.yml exec -T app \
  ocmgr apikey create --name "local" --scopes read,write --json
```

**Check**: a `token` starting `ocmgr_live_`. It is printed once and stored only as
a hash. Then prove the API and the compatibility layer both answer:

```sh
curl -fsS -H "Authorization: Bearer <token>" localhost:3000/v1/members
curl -fsS -H "Authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"id":"u-1","fullName":"Ada Lovelace","email":"ada@example.com"}' \
  localhost:3000/community/v1/source/12345/user
curl -fsS -H "Authorization: Bearer <token>" \
  'localhost:3000/community/v1/members?email=ada@example.com'
```

**Check**: `200`, then `202` with a `memberId`, then a one-element array with
that same member. That is the whole graph working: a push became an identity,
the identity became a member, and the member reads back.

## Step 7 — sign a person in

The web UI is served at `/` on the same origin as the API, but `/auth/*` and the
sign-in page are mounted only when `OCMGR_AUTH_SECRET` *and*
`OCMGR_PUBLIC_URL` are both set in `deploy/.env`. `doctor --init` writes
both — the URL defaults to `http://localhost:3000`, where the compose stack
answers — so a local stack has a sign-in surface at that address with no
domain at all: a loopback address is the one exemption from the https rule, and
`cookie_security` passes it because that is what a browser wants there. If
`OCMGR_PORT` moves the host port, set `OCMGR_PUBLIC_URL` to the same port
(`http://localhost:<port>`) and `docker compose -f deploy/docker-compose.yml up -d`
to pick it up. Anything else people will type goes in with
`doctor --init --public-url https://…`.

Nobody can invite the first owner, so the terminal does:

```sh
docker compose -f deploy/docker-compose.yml exec -T app \
  ocmgr admin user create --email you@example.com --json
```

**Check**: the JSON carries `signInUrl`. Open it. That output is the only copy
of this link: it is emailed as well only when `SMTP_URL` is set, and it is never
written to the server log, so keep it until it has been used. If it is lost or
expires, run the same command again for a fresh one.

## Step 8 — point an agent at it

For Claude Code on this machine:

```sh
claude mcp add datum \
  -- docker compose -f "$PWD/deploy/docker-compose.yml" exec -T app ocmgr mcp
```

**Check**: `/mcp` in Claude Code lists `datum` with its tools.

No `--env DATABASE_URL` here, and three separate reasons why not. The server
runs *inside* the container, which already has `DATABASE_URL` and
`OCMGR_WORKSPACE` from `deploy/.env`, and `docker compose exec` does not
forward the client's environment into it — so the flag would do nothing. The
value would be wrong anyway: the `db` service publishes no ports, so
`localhost:5432` is not reachable from this machine. And it would mean reading
the generated password back out of `deploy/.env` to paste it into a command,
which is the one thing this skill tells you not to do.

To point it at a *different* workspace, set `OCMGR_WORKSPACE` in
`deploy/.env` and `docker compose … up -d`; to allow the write tools, add
`OCMGR_MCP_WRITE=1` to the same file. They refuse until you do, and are
still listed while they refuse — "not permitted here" and "does not exist" are
different facts.

The hosted route — `claude mcp add --transport http datum
https://<host>/mcp/<workspace-id>`, with a consent page and per-person
attribution instead of a switch in a file (ADR 0009) — needs a public https URL
for a hosted client such as Claude.ai, which a local stack does not have.
`ocmgr doctor`'s `agent_auth` can still pass on the loopback URL, because a
client on this machine can use it; that does not make it reachable from
anywhere else. `https://ocmgr.com/docs/agents/client-setup` is the page for when there is a domain.

## Outbound events, if they want them (optional)

Off by default, and that is the normal case: every event is recorded in
`outbound_events` whatever happens, and `ocmgr events list --json` /
`GET /v1/events` page the same log. Only *delivery* needs Outpost, which is
three more containers (ADR 0017).

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/deploy:/env" --entrypoint ocmgr ocmgr:local \
  doctor --init --with-events --out /env/.env --json
docker compose -f deploy/docker-compose.yml up -d app
until curl -fsS localhost:3000/healthz; do sleep 2; done
docker compose -f deploy/docker-compose.yml --profile events up -d
```

The order matters: `--with-events` generates the six `OUTPOST_*` secrets, and
the app has to boot once with `OUTPOST_POSTGRES_PASSWORD` in the file before
Outpost can log in — `ocmgr migrate` is what puts that password on the
`ocmgr_outpost` role, which the migration created NOLOGIN.

**Check**:

```sh
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json \
  | jq '.checks[] | select(.name == "outpost")'
```

`ok`, rather than skipped. If the profile refuses to start,
`--profile events logs events-preflight` names the secret that is missing.

## Backups, even on a laptop

Nothing is scheduled that the user has to set up — the worker in the app
container already takes a nightly dump and an hourly decisions-only one. On a
laptop it writes into the `data` volume and that is fine; say plainly that a
volume on the same machine is not a backup, and that the bucket and age key in
`https://ocmgr.com/docs/self-hosting/operations` are what make it one.

```sh
docker compose -f deploy/docker-compose.yml exec -T app ocmgr backup --json
docker compose -f deploy/docker-compose.yml exec -T app ocmgr restore-test --json
```

**Check**: the backup's `manifest.encrypted` (false on a laptop with no
`OCMGR_BACKUP_PUBKEY`, and the command says so), and `restore-test`'s `ok`
with all four checks — `migrations`, `row_counts`, `rls`, `tenant_read`. That
second command is worth running once even locally: it is the only thing that
turns "a dump exists" into "a dump restores".

## Stopping and starting

- Stop, keep the data: `docker compose -f deploy/docker-compose.yml stop`
- Start again: `docker compose -f deploy/docker-compose.yml up -d`
- **Delete everything, including the database**: `docker compose -f deploy/docker-compose.yml down -v`. Confirm with the user before running this; `-v` destroys the volumes and there is no undo.

### Agent privacy settings and key purpose

Inspect `ocmgr workspace settings show --json`. Set the mode with
`ocmgr workspace settings set --agent-privacy standard|masked|pseudonymous --json`
(choose one value). `ocmgr apikey create --purpose agent|integration` chooses
how `/v1` follows this setting; omit the flag for the workspace default:
integration in standard, agent otherwise. Existing keys remain integration.
Use agent keys for agents; an explicit integration choice in a non-standard
workspace is audited. This is accountability, not enforcement.

Pseudonymous tools return `{{datum:<member id>}}` references and labels.
An agent channel cannot loosen its mode. Custom values stay withheld unless
an admin uses `ocmgr custom-fields update <field> --agent-visible --json`;
`--no-agent-visible` hides them again. Agents cannot enable the flag while
pseudonymous. Ordinary terminal commands and integration keys remain available
for owner changes. This is pseudonymisation, not anonymisation.


For multi-vendor agent workflows, connect Datum's workspace MCP endpoint and
use `act` with write access. Register the vendors as gateway servers; resolve
references only in the parent and return redacted results to the script.
Use `dry_run` then a reviewed `plan_hash`; set `act_only` on gateway policies
when all vendor calls must go through scripts. Connecting a vendor directly is
outside Datum's control. Follow `https://ocmgr.com/docs/agents/client-setup#multi-vendor-workflows-with-act`
for policies, budgets and a runnable two-vendor example. Do not test deployment
health by executing a real vendor write.


`doctor --init` writes `OCMGR_EGRESS_PRIVATE=deny` when that variable is absent,
and preserves an existing value. Check `ocmgr doctor --json` after starting the
stack: `egress_private` warns when private egress is allowed with more than one
workspace, even without outbound events. Set `deny` and restart app and workers
to restrict connections to public destinations; keep `allow` only for an
instance whose every workspace is trusted with private-network integrations.
