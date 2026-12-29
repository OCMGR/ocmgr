---
name: deploy-droplet
description: Install Datum on a fresh Ubuntu 24.04 VPS (DigitalOcean droplet, Hetzner, EC2, any SSH-reachable box) and leave it serving with TLS. Use when the user asks to deploy, install or set up Datum on a server, droplet, VPS or remote host.
---

# Deploy Datum to a droplet

You are driving an installation on a machine you can only reach over SSH. The
installer is idempotent, so a step that fails can be retried; **what you must
not do is continue past a failed check**. Every step below is a command and then
the command that proves it worked. Run the check. If it fails, stop, report the
output, and fix that step before moving on.

The owner can also use **Sources → Connect a source** in the signed-in browser.
`list_connectors` (`connection kinds --json`) supplies the five catalogue groups;
`describe_connector` (`connection setup <kind> --json`) supplies exactly the same
inputs and numbered human steps as the setup screen. Secret fields are submitted
once into the vault and never read back. For OAuth, **Connect** opens the
provider approval and the setup screen waits for authorization; finish with
**Verify**, and require `ok:true` before ingesting. A Sources row opens the
verification facts, human steps and, for generic connections, the intake log.

## Before anything

Ask for, and do not guess:

1. **The SSH target** — `user@host`, or a `Host` entry in the user's SSH config.
   You need root or passwordless `sudo` there.
2. **A domain name**, if they want HTTPS. It must already have an A record
   pointing at that machine; the installer turns on Caddy, which fetches a
   certificate and will fail loudly if DNS is not there yet. Without a domain
   the app binds `127.0.0.1:3000` and is reachable only through an SSH tunnel,
   which is a perfectly good way to try it.

Say what you are about to do to their machine (install Docker, enable ufw with
22/80/443 open, clone into `/opt/ocmgr`, start two containers) and get a
yes before the first command.

## Step 1 — reach the machine

```sh
ssh <target> 'set -e; . /etc/os-release; echo "$PRETTY_NAME"; id -u; free -m | awk "NR==2{print \$2\" MB RAM\"}"; df -h / | awk "NR==2{print \$4\" free\"}"'
```

**Check**: Ubuntu 24.04 (22.04 works; anything else, warn the user), and at least
about 2 GB of RAM and 10 GB free. Postgres plus the app is comfortable in 2 GB;
in 1 GB the image build is what runs out of memory first — on a 1 GB box, build
the image elsewhere and push it to a registry instead.

If DNS is involved:

```sh
dig +short <domain>
```

**Check**: the answer is the droplet's public IP. If it is empty or different,
stop — Caddy cannot get a certificate and the install will end with a working
app that nothing can reach. Tell the user which record to add and wait.

## Step 2 — run the installer

```sh
ssh <target> 'sudo bash -c "curl -fsSL https://raw.githubusercontent.com/OCMGR/ocmgr/main/deploy/droplet/install.sh -o /tmp/ocmgr-install.sh && bash /tmp/ocmgr-install.sh --domain <domain> --json"'
```

Without a domain, drop `--domain`. Add `--with-events` only if the user wants
outbound webhooks now (ADR 0017) — it starts three more containers, and without
it every event is still recorded and readable through `GET /v1/events`, which is
what most installs want. Expect it to take a few minutes: most of it is
`docker build`.

With `--domain` the installer also writes `OCMGR_TRUST_PROXY=1`, because
Caddy is then one reverse proxy in front of `serve` and the unauthenticated
rate-limit bucket is keyed on who the caller is (ADR 0024). If the user puts
anything else in front — Cloudflare, their own nginx — that number is no longer
1, and `doctor`'s `trusted_proxy` check measures it and names the right one.

**Check**: the command exits 0 and the JSON on stdout has `"ok": true`. Parse it
— it carries `directory`, `revision`, `url`, the `steps` that ran and the whole
`doctor` report. If `ok` is false, read `doctor.checks` and find the entries
with `"status": "failed"`: each one carries a `hint` and a `docs_url` that says
what to do. Do that, then re-run the installer (it is idempotent). If `ok` is
false and `doctor` is `null`, doctor never produced a report (the app container
was not answering); run it yourself to get one:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json'
```

If the installer died before printing JSON, get the story:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml ps && sudo docker compose -f deploy/docker-compose.yml logs --tail 60'
```

## Step 3 — prove it is serving

From the droplet:

```sh
ssh <target> 'curl -fsS http://127.0.0.1:3000/healthz'
```

**Check**: `{"status":"ok","database":"ok",…}`.

With a domain, from your own machine:

```sh
curl -fsS https://<domain>/healthz
```

**Check**: the same JSON, over HTTPS, with no certificate warning. A hang here
is almost always the firewall or DNS, not the app — you have already proved the
app is answering on the box.

Without a domain, prove it through a tunnel instead:

```sh
ssh -f -N -L 3000:127.0.0.1:3000 <target> && curl -fsS http://127.0.0.1:3000/healthz
```

## Step 4 — the workspace

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr workspace create --name "<the community>" --json'
```

**Check**: JSON with an `id`. Put it in the environment so every later command
does not need `--workspace`:

```sh
ssh <target> 'cd /opt/ocmgr && sudo sh -c "grep -q ^OCMGR_WORKSPACE= deploy/.env && sed -i \"s|^OCMGR_WORKSPACE=.*|OCMGR_WORKSPACE=<id>|\" deploy/.env || echo OCMGR_WORKSPACE=<id> >> deploy/.env" && sudo docker compose -f deploy/docker-compose.yml up -d'
```

**Check**:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app printenv OCMGR_WORKSPACE'
```

prints the id.

## Step 5 — the first API key

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr apikey create --name "first" --scopes read,write --json'
```

**Check**: the JSON has a `token` starting `ocmgr_live_`. **This is the only time
it exists** — it is stored as a SHA-256 and nowhere else. Give it to the user
immediately and tell them to put it in their password manager; do not put it in
a file in the repository or in a commit message. Then prove it:

```sh
curl -fsS -H "Authorization: Bearer <token>" https://<domain>/v1/members
```

**Check**: 200 with an empty member list. A 401 means the token was mistyped;
issue another rather than debugging the string.

## Step 6 — sign the person in

Everything so far is a terminal holding `DATABASE_URL`. The web UI is a browser
holding a cookie, and the two are bridged exactly once: **nobody can invite the
first owner**, so this command makes them one. Skipping it leaves an instance
with a sign-in page that nobody has an account for.

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr admin user create --email <their-address> --json'
```

**Check**: the JSON carries `signInUrl`. Give the user that link — it is
single-use and it expires. With `SMTP_URL` set in `deploy/.env` it is emailed
as well and the JSON says so (`emailed`); without one this output is the only
copy, because the command does not write it to the server log. If the link is
lost or expires, run the same command again: it reuses the account and prints a
fresh link.

Without `--domain` this step still applies. `doctor --init` writes the
loopback default `OCMGR_PUBLIC_URL=http://localhost:3000` and a generated
`OCMGR_AUTH_SECRET`, so sign-in is mounted and the `signInUrl` points at
`http://localhost:3000`. The user opens it through the tunnel from Step 3
(`ssh -f -N -L 3000:127.0.0.1:3000 <target>`), typed as `localhost`, not
`127.0.0.1`: the session cookie belongs to the public URL's host. `doctor`'s
`auth_secret` and `cookie_security` checks are what to read if a sign-in link
lands on the sign-in page again.

Everybody after the first is invited from **Settings → Members**; do not run
this command a second time for a colleague. Before the first invitation, set
`SMTP_URL` in `deploy/.env` (`smtp://user:password@host:587` at whichever
provider the team already uses — Google Workspace, Microsoft 365, SES,
Postmark, Resend; the product speaks plain SMTP and nothing vendor-specific)
and restart the stack. An invitation sent without it goes to the server log,
which the invitee cannot read.

**Check**: `ocmgr doctor --json` reports the `smtp` check `ok` rather than
`skipped`:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json' | jq '.checks[] | select(.name == "smtp")'
```

## Step 7 — the second copy

An instance whose only copy of the database is the machine it runs on is one
lost droplet from being gone. Do this before handing over, not after.

The nightly dump and the hourly decisions-only one are **already scheduled** —
the worker inside the app container runs them (ADR 0014). What they need is
somewhere to write and something to encrypt to:

```sh
age-keygen -pq -o backup-key.txt    # on YOUR machine, never on the droplet; age 1.3+
```

Give the user the file. Then put the **public** half and a bucket into
`deploy/.env` on the droplet:

```sh
ssh <target> 'cd /opt/ocmgr && sudo tee -a deploy/.env >/dev/null' <<'ENV'
OCMGR_BACKUP_PUBKEY=age1pq1…
OCMGR_BACKUP_S3_URL=s3://their-bucket/ocmgr
OCMGR_BACKUP_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
OCMGR_BACKUP_S3_REGION=auto
AWS_ACCESS_KEY_ID=…
AWS_SECRET_ACCESS_KEY=…
ENV
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml up -d'
```

**Check**, both of these:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json' \
  | jq '.checks[] | select(.name == "backup_target")'
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr backup --json' \
  | jq '.manifest | {encrypted, rows: .rows.members, remote}'
```

`backup_target` is `ok` rather than `skipped`, and the manifest says
`encrypted: true` with `remote.verified: true` — the object was read back with a
HEAD after it was written, so "it uploaded" is a fact rather than a hope.

**The private half never goes on the droplet.** It is what turns a dump back
into a database, and an instance holding the key to its own backups is one
compromise away from both. Tell the user in those words, and tell them where it
belongs: a password manager. `ocmgr restore-test` is how it is proved, and
that is the one moment the private half comes near the machine.

Offer to sign the backups too: it is what lets a restore tell that nobody
replaced one in the bucket. `deploy/.env.example` has the command that prints
`OCMGR_BACKUP_SIGNING_KEY` and `OCMGR_BACKUP_VERIFY_KEYS`. Put both in
`deploy/.env`, and have the user keep the second beside the age private half.
`backup_target` then says `new backups are signed`.

## Step 8 — the agent connector

With a `--domain`, the instance is its own OAuth authorization server and every
workspace has an MCP URL a person can paste into Claude.ai with nothing to copy
(ADR 0009). Prove it before handing over:

```sh
ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json' \
  | jq '.checks[] | select(.name == "agent_auth")'
curl -fsS https://<domain>/.well-known/oauth-authorization-server | jq '{issuer, authorization_endpoint, jwks_uri}'
curl -fsS https://<domain>/.well-known/oauth-protected-resource/mcp/<workspace-id> | jq '{resource, authorization_servers}'
```

**Check**: `agent_auth` is `ok`; the metadata's `issuer` is exactly
`https://<domain>` with no trailing slash; the protected-resource document's
`resource` is `https://<domain>/mcp/<workspace-id>`.

A `failed` here is nearly always one of two things and both are in front of the
container: `OCMGR_PUBLIC_URL` in `deploy/.env` is not the URL people
actually reach (a trailing slash, http against https), or something is filtering
`/.well-known`. Read the check's `hint`; it names which of the four questions
failed. Without `--domain` the check is `skipped` and that is correct — an
instance with no https URL cannot be an authorization server, and agents connect
to it with an API key.

## Step 9 — hand over

Report: the URL, the workspace id, the MCP URL
(`https://<domain>/mcp/<workspace-id>`), where the checkout is
(`/opt/ocmgr`), that `deploy/.env` on that box is the one file holding its
configuration and must be copied somewhere else, and where the backup key is —
naming the fact that the private half is the only thing that can read a dump and
is deliberately not on the droplet. Point at `https://ocmgr.com/docs/agents/client-setup` for
adding it to Claude.ai — it is two clicks and no credential. Then offer the
`connect-sources` skill — an instance with no connections has nothing in it.

## When something is wrong

- **`docker build` killed** — out of memory. Give the box more RAM or add swap.
- **Caddy will not get a certificate** — `sudo docker compose -f deploy/docker-compose.yml --profile tls logs caddy`. Almost always DNS not yet propagated, or ports 80/443 taken by an nginx the image ships with.
- **The app restarts in a loop** — `logs app`. The entrypoint runs migrations first, so a migration failure looks like a crash loop; the log line says which.
- **`doctor` fails on `rls` or `app_role`** — do not paper over it. Those two are what keep one workspace's data out of another's; report exactly what it said.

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
