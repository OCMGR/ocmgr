# Setting OCMGR up

Served to agents as `ocmgr://docs/setup`. Every step is a command you can
run; the only things a human has to do are the clicks a vendor insists on.

## What you need

- **Postgres 17** you can create tables in. `DATABASE_URL` points at it.
- **Node 22.22.2+ in the 22.x line, 24.15.0+ in the 24.x line, or 26+**
  and the `ocmgr` binary. The checkout pins Node **22.23.5**, matching the
  Docker image; run `nvm install && nvm use` before `pnpm install`. Older
  Node 22 releases do not satisfy the HTTP client and DOM dependency requirements.
  From a checkout:
  `pnpm -r --filter '@ocmgr/cli...' build`, then `node packages/cli/dist/bin.js`.
  (`ocmgr` below means that command.)
- Credentials for whichever sources you are connecting: `GITHUB_TOKEN` for
  GitHub, `SLACK_BOT_TOKEN` for the Slack Web API. A Slack **export** ZIP needs
  no credential at all.

Every command takes `--json`. Data goes to stdout, progress to stderr, and a
failure is one `{"error": {"code", "message", "hint"}}` object on stderr with a
documented exit code (see `AGENTS.md`). Mutating commands take `--dry-run`,
which does the real work in a transaction that is rolled back.

## 1. Migrate

```sh
export DATABASE_URL=postgres://user:pass@host:5432/ocmgr
ocmgr migrate --json
```

Idempotent. If a later command reports `DATABASE` with the hint "Run
`ocmgr migrate` first", this step was skipped.

## 2. Create a workspace

```sh
ocmgr workspace create --name "My community" --json   # prints {"id": "..."}
export OCMGR_WORKSPACE=<id>
```

A workspace is the tenancy boundary: every table carries its id and RLS
enforces it. One community, one workspace.

## 3. Connect the sources

In the browser, an owner can open **Sources → Connect a source**
(`/sources/connect`), search the five catalogue groups, and choose a kind.
Follow the numbered human steps, enter the descriptor's configuration and
secret fields, then press **Verify**. This creates the connection before
checking it; secret values go once into the vault and disappear from the form.
For OAuth, press **Connect**, approve the provider in the new tab, then return
and **Verify**. Check for `ok` and read every fact, especially Slack's
`emailScope`. A false check is a reason to fix setup before importing.

The same catalogue and steps are available at a terminal:

```sh
ocmgr connection kinds --json
ocmgr connection setup discourse --json
```

Open a row in **Sources** to verify again, read the human steps, or inspect a
generic source's intake log. **Errors only** narrows that log; selecting a
receipt shows the retained payload, and **Replay** creates a new receipt id.
Transport payloads expire after 14 days. **Pause / Resume** updates a connection;
it does not remove its history. Write-only connections stay labelled in Sources
and link to **Settings → Destinations → Sinks**.


Ask the connector what it needs before creating anything:

```sh
ocmgr connection setup github --json
ocmgr connection setup slack --json
```

The descriptor lists the inputs, and any human step as `{human_url,
what_to_say}`. **Stop there**: give the person the URL and the words, wait for
them to finish, and carry on. Do not attempt a vendor OAuth flow yourself.

```sh
ocmgr connection create --kind github --config '{"org":"my-org"}' --json
ocmgr connection create --kind slack-export --config '{"path":"/path/to/export.zip"}' --json
ocmgr connection create --kind slack --config '{"history": false}' --json   # needs SLACK_BOT_TOKEN
ocmgr connection verify <connectionId> --json
```

`verify` on the Slack API connector reports `details.emailScope`. If it is
`false`, the install dropped `users:read.email`, the connector will read no
addresses, and matching loses its deterministic tier — say so rather than
adjusting weights. See `ocmgr://docs/connectors`.

## 4. Ingest, hash, match, rebuild

```sh
ocmgr ingest <connectionId> --json     # resumes from its stored cursor; safe to repeat
ocmgr avatars hash --json              # a blocking key depends on it
ocmgr match --all --json
ocmgr profiles rebuild --json
ocmgr stats --json
```

`stats` is the honest summary: identities per source, members, links by method,
and the size of the review queue.

## 5. Work the review queue

```sh
ocmgr review list --min-score 0.8 --limit 10 --json
ocmgr review decide <reviewItemId> --merge --reason "same person, verified by hand" --json
ocmgr review export-html --out review-queue.html --force   # for a human, J/K navigation, masked emails; --force replaces an earlier page
```

Each item carries an `actions` block saying exactly what merge / not the same /
skip would write. Nothing there is destructive: a merge is a link, "not the
same" is a revocable assertion.

## 6. Sign a person in

Everything above is a terminal holding `DATABASE_URL`. The web UI is a browser
holding a cookie, and the two are bridged exactly once: **nobody can invite the
first owner**, so the terminal makes them one.

```sh
ocmgr admin user create --email you@example.com --json   # prints .signInUrl
```

The link is emailed when `SMTP_URL` is set and printed to the server log under a
banner when it is not — never dropped silently, because it is the only way in.
Everybody after the first is invited from **Settings → Members**.

`/auth/*` and the sign-in page are mounted only when `OCMGR_AUTH_SECRET`
*and* `OCMGR_PUBLIC_URL` are both set (`doctor --init` writes both; the URL
defaults to `http://localhost:3000` and `--public-url` sets the one people
will type). With neither, there is
no sign-in surface at all — a supported way to run this, reachable by API key
alone, and what the UI says instead of showing a form nothing answers.
`doctor`'s `auth_secret`, `smtp`, `cookie_security` and `auth_role` checks are
the four ways this goes wrong quietly; see [signing-in](#signing-in).

## 7. Connect an agent over MCP

Two ways, and the first is the one to reach for.

**Hosted, over OAuth.** If this instance has a public https URL and sign-in
configured, every workspace has an MCP URL that goes straight into Claude.ai,
ChatGPT, Cursor or `claude mcp add --transport http` — no credential to copy
anywhere. It is on **Settings → Access → Agents & connectors**, under **Connect an agent → Copy URL**:

```
https://ocmgr.example.com/mcp/<workspace-id>
```

`docs/mcp-connector.md` is the whole of it: the two clicks, what the consent
page says and why, and how to disconnect. `ocmgr doctor`'s `agent_auth`
check is what to run when a connector will not attach.

**Locally, over stdio.** `ocmgr mcp` serves the same tools on stdin/stdout
against the database directly. It is the right choice when the agent runs where
the database is and there is no public URL at all, and the wrong one for a
laptop, because the database credentials have to be on that laptop. Configure a
client with the command, the two environment variables, and — only if the agent
should be able to write — `OCMGR_MCP_WRITE=1`:

```json
{
  "mcpServers": {
    "datum": {
      "command": "node",
      "args": ["/absolute/path/to/packages/cli/dist/bin.js", "mcp"],
      "env": {
        "DATABASE_URL": "postgres://user:pass@host:5432/ocmgr",
        "OCMGR_WORKSPACE": "<workspace id>"
      }
    }
  }
}
```

- **Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json`
  (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart.
- **Claude Code**: `claude mcp add datum --env DATABASE_URL=… --env OCMGR_WORKSPACE=… -- node /absolute/path/packages/cli/dist/bin.js mcp`
- **Cursor**: `.cursor/mcp.json` in the project, same shape.

Check it without a client:

```sh
npx @modelcontextprotocol/inspector --cli node packages/cli/dist/bin.js mcp --method tools/list
```

`docs/mcp-smoke.md` has the full per-tool checklist.

## Where things are

- `AGENTS.md` — the ground rules, the CLI reference and the error contract.
- [`hosting.md`](hosting.md) — the same stack on Render, from `deploy/render.yaml`, and the runbook for moving off it.
- `ocmgr://docs/connectors` — what each source gives you.
- `ocmgr://docs/api` — every capability with its tool, command and route.

## Pieces

The `pieces` doctor check verifies that `$OCMGR_DATA_DIR/pieces` is writable and
all reviewed catalogue pins are installed with matching integrity. Docker images
ship immutable pins in `/app/pieces`; the data volume stores self-host additions.
Run `ocmgr pieces list --json`, then `ocmgr pieces install --json` if a reviewed
pin is missing on a self-host install, and rerun `ocmgr doctor --json`.
Hosted processes set `OCMGR_PIECES_IMAGE_ONLY=1`; replace their image to add a pin.
See [pieces setup](pieces.md).

## What `doctor` checks

Every check `ocmgr doctor` reports carries a `docs_url` pointing at one of
these headings, so the hint has somewhere to send you. All of them run even
after one fails — the report is the whole picture, not the first thing that
broke. They are grouped below by what they are about rather than by the order
`doctor` happens to run them in, which is an implementation detail and has
changed twice.

A check is `ok`, `failed`, or `skipped`. **A skip is not a failure**: a
workspace that imports Slack exports and nothing else has no tokens to probe,
and must still come out green.

### telemetry

Reports whether traces are on or off, the effective sampler (for example
`parentbased_traceidratio 0.1`), and each skipped transport. Skipped when no
listener or signal exporter is enabled. Otherwise checks the separate local
`/metrics` listener (200), an empty metrics export when OTLP metric push is
enabled, an empty traces export when tracing is enabled (any 2xx for each,
HTTP/protobuf), and visibility of all roles' sessions in
`pg_stat_activity`. The endpoint is operator transport, never on the app port.
A partial statistics view fails with the exact grant for the login:
`GRANT pg_read_all_stats TO <role> WITH INHERIT TRUE;` (`pg_monitor` also works).
`WITH INHERIT TRUE` matters for a `NOINHERIT` login, such as the `ocmgr` login
flex provisioning creates: a plain grant makes it a member without giving it the
privilege. An administrator must apply that grant. Doctor never prints OTLP headers.

The worker samples queue counts at most once a minute and oldest-runnable ages
at most once every two minutes, with a transaction-local 10-second statement
timeout on the runnable query. `datum.queue.oldest_runnable` publishes nothing
until its first successful read after each process start; only a successful
read can report zero for a queue without runnable jobs. Failed reads retain the
last ages for less than 10 minutes from the last successful read. At that bound
the ages disappear from collection, even if sampling has stalled, and a later
successful read restores them. Retained ages do not increase with elapsed time.
An installation-check failure cannot establish or refresh these ages.

Monitor `datum.telemetry.sampler.partial` alongside queue age: failed reads keep
it at 1 through intervening ticks until the affected sampler succeeds, and
other partial samplers can keep it at 1 after queue reads recover. Missing ages
mean unknown, not an empty queue; an age-threshold alert alone cannot detect a
prolonged sampling failure. Sampler failures and recoveries are logged on state
transitions, including failures that recur after recovery.

### environment

`OCMGR_*` and the credential variables, validated against the Zod schema in
`packages/cli/src/doctor/env.ts` — which is the only complete list of what the
code reads. A value that is set but malformed is named with what was wrong with
it; the values themselves are never printed.

Fix: `ocmgr doctor --init --out deploy/.env` writes a file with every
variable and a comment for each, and never overwrites one you have set.

New `doctor --init` environments include `OCMGR_EGRESS_PRIVATE=deny`. Existing
values are preserved. The `egress_private` check warns when an instance with
more than one workspace allows private egress, even without `OUTPOST_URL`.

### judgment-fake

`env` also fails when `OCMGR_JUDGMENT_FAKE=1` is set and `OCMGR_PUBLIC_URL`
names a host other than `localhost`, `127.0.0.0/8` or `::1`. The flag lets
`ocmgr judgment eval --provider fake` use a deterministic stand-in for a
judgment provider (ADR 0035). It is for calibrating on a development machine,
and on an instance people can reach it lets an admin have that stand-in answer
questions about real members.

Fix: remove `OCMGR_JUDGMENT_FAKE` from the instance's `.env` and restart, then
check that `ocmgr doctor --json` reports `env` as `ok`.

### postgres

Reachable, and at least Postgres 16 — the schema uses generated columns and
`NULLS NOT DISTINCT`. The bundled compose stack is 17.

This check also covers **db_password**: the database password in `DATABASE_URL`
must not be one that ships with OCMGR (`change-me`, `ocmgr`,
`postgres`, …). Those are in a public repository, so they are not passwords.
`doctor --init` generates a random one; changing it afterwards is `ALTER ROLE
<user> WITH PASSWORD '<new>'` plus `POSTGRES_PASSWORD` and `DATABASE_URL`
together, then a restart. It is `skipped` when the URL carries no password at
all — a unix socket, a client certificate, a managed provider's own scheme.

### extensions

`pg_trgm`, `pgcrypto` and `unaccent`, which the normalisers and the trigram
indexes need. `create extension if not exists <name>` as a superuser.

### migrations

The database is at the same head as the image: the newest timestamp in
`drizzle.__drizzle_migrations` is the last entry in the image's migration
journal, and every entry before it is recorded too. `ocmgr migrate` applies
what is missing; the app container does it for you before it serves. A
journal entry *older* than the newest recorded one that was never applied is
reported by name, because the migrator only applies what is newer than the
last recorded migration and `migrate` will not reach it.

### roles

`SET ROLE ocmgr_app` works and that role does **not** have `BYPASSRLS`. A
role that bypasses row-level security makes every tenant boundary in the
product advisory.

### row-level-security

Every tenant table in `public` forces RLS and carries a `tenant_isolation`
policy — the same catalog lint `packages/db/test/migrations.test.ts` runs. A
table added by hand, or a policy dropped during an incident, is invisible until
somebody reads another workspace's rows.

The seven `auth_*` tables are excluded, by name, and the count in the check's
detail line says how many. They are the tables that *decide* which workspace a
request is in — a session row is read to find out — so a policy on
`app.workspace_id` would be circular, and one person belongs to more than one
workspace so a `workspace_id` on the account would be wrong. Their boundary is
a grant instead, which the `auth_role` check below is about.

### public-url

From the machine running `doctor`, `OCMGR_PUBLIC_URL` + `/healthz` must
answer directly with HTTP 200 and JSON containing `"status": "ok"` and
`"database": "ok"`. A redirect fails the check. The check is skipped when
`OCMGR_PUBLIC_URL` is unset.

### connector-credentials

`env_credentials` warns when connector environment variables will be ignored by
served requests. Store secrets on the connection with `ocmgr connection create
--secret`. Only single-tenant instances may opt in with `OCMGR_ENV_CREDENTIALS=1`;
doctor also warns when this flag is set with more than one workspace. These
warnings are advisory and do not change the command’s exit status. Local CLI
commands and stdio MCP retain environment fallback.

`GITHUB_TOKEN` and `SLACK_BOT_TOKEN` are still accepted by the vendor, and
report what they can see: GitHub without `read:user` reads no profile email
addresses, and Slack without `users:read.email` reads none at all — which is
the difference between most links being made without a human and none of them.
Skipped when a token is not set.

### data-directory

`OCMGR_DATA_DIR` (`/data` in the image) exists and is writable by the uid
the process runs as. Exports, the avatar cache and pre-upgrade dumps go there.

### billing

`OCMGR_BILLING`, and when it is `polar`, the four `POLAR_*` variables
(ADR 0018). **Skipped when billing is off**, which is the default and what a
self-hosted instance is.

It first asks whether the process would bill anybody at all. An incomplete
`polar` configuration — POLAR_WEBHOOK_SECRET unset, say — starts `serve` with
billing *off*: no checkout, no `/webhooks/polar`, no gate and no Billing
section, and nothing in any log to say so. That is a failure here rather than
a green check about four strings.

Then it asks Polar three read questions with the token as configured — the
product, one subscription, one customer — because the scopes that make a
checkout page open are not the ones the nightly reconcile and the webhook path
need, and a token missing `subscriptions:read` fails only at 03:17 in a log. It
reads the product back while it is there: it must be in this organisation and
environment, recurring (the gate reads subscription status), not archived, and
carrying no price anybody can pay nothing for — a fixed price of zero, which is
what "free forever in one currency" looks like when a second currency was added
by hand; a legacy `free` price; or a pay-what-you-want price with no minimum.
`customer_sessions:write` cannot be probed without minting a session, so the
hint names it instead. docs/billing.md, step 5, is the scope list.

### backups

Whether this instance could take a second copy of its database, and whether it
has (ADR 0014). It is the check that most wants to say more than it honestly
can, so it says exactly four things:

1. **`pg_dump` is on PATH.** The shipped image carries `postgresql-client-17`
   and `age`, so a backup taken inside the container works and is the normal
   way to take one. Whether the client is *older than the server* — pg_dump
   refuses to dump a server newer than itself, and writes nothing — is checked
   by `ocmgr backup` itself, which is where a connection exists to ask.
2. **The bucket answers, with the credentials the nightly job will use.** One
   HEAD on a key that is not there: 404 is the good answer, and it proves the
   endpoint, the region, the bucket and the token all agree. Nothing else asks
   this until 03:00, and both ways it goes wrong — a bucket OCMGR did not
   create because it never creates one, and a token scoped to a different one —
   look exactly like a working configuration from outside.
3. **`OCMGR_BACKUP_DIR`** (default `$OCMGR_DATA_DIR/backups`) exists
   and is writable. A dump is written here before it is uploaded, so this
   matters whether or not there is a bucket.
4. **age 1.3 or later can encrypt to the post-quantum recipient in `OCMGR_BACKUP_PUBKEY`.** A dump holds
   every address in the community, and its whole purpose is to be copied off
   this machine. `ocmgr backup` refuses rather than silently writing an
   unencrypted file when a recipient is configured and `age` is missing — which
   means backups stop, loudly, instead of leaking.
5. **The newest successful full backup's snapshot is under 48 hours old, and left the machine.**
   Age uses the manifest's `startedAt` stored in `ops.backup_runs.details`,
   falling back to the run's `started_at` when that field is absent or invalid.
   Timestamps need an explicit timezone; a future timestamp fails the check
   with a hint to check the database clock. Upload time does not reset the age.
   History comes from `ops.backup_runs`: `/data` is ephemeral on
   the hosted stack, so an instance backing up faithfully to a bucket has an
   empty local directory after every deploy, and a check that called that a
   missing backup would be a red report on a healthy install. A bucket of dumps
   from March looks exactly like a working backup in a listing.

**Skipped** on an instance that has configured none of it — which is a statement
about this build rather than approval: the platform's snapshots and the compose
volume are the *same copy* as the database, and neither survives losing the
machine or the account.

```sh
age-keygen -pq -o backup-key.txt      # post-quantum; keep the private half off this machine
ocmgr backup --json              # writes <dir>/ocmgr-<stamp>-<run-id>.dump.age
```

Each run writes a `.manifest.json` beside the dump. When the manifest is present,
`restore` and `restore-test` verify the file's byte length and SHA-256 before
restoring it. The manifest also records the migration count and public table row
counts for comparison with the restored database. Both commands accept older
archive names without a run ID.

None of it is a command anybody has to remember to run. The worker schedules
`system.backup` at 03:00 and `system.backup_decisions` at :17 past the hour, and
every run — success, failure **or** skip — writes a row to `ops.backup_runs`
that `ocmgr jobs status --json | jq .backups` and `GET /v1/ops` report.
`OCMGR_BACKUP_S3_URL` and its credentials put the dump in a bucket, read
back with a HEAD before the run reports success; `ocmgr restore` brings one
back and `ocmgr restore-test` proves one does. [hosting.md](hosting.md#backups) is the
runbook, including the role a dump reads with.

### backup-role

Which role reads past row-level security to take the dump (migration 0042,
ADR 0014). A backup has to read every tenant's rows; this check is about what
else holds that power for the other twenty-three hours of the day.

- **ok** when `ocmgr_backup` is there and privileged, inherits `pg_read_all_data`, and this connection
  may `SET ROLE` to it. That role cannot log in, so there is no credential to
  leak, and an ordinary query on this connection sees exactly what it did
  before.
- **failed** when inherited read access is missing: explicit grants on existing
  schemas do not cover a queue schema created later. Run `ocmgr migrate`; if the
  managed database cannot grant the predefined role, a superuser must run
  `GRANT pg_read_all_data TO ocmgr_backup WITH INHERIT TRUE;`. Keep the application's
  membership in `ocmgr_backup` at `WITH INHERIT FALSE, SET TRUE`.
- **failed** when the role is missing (`ocmgr migrate`), or exists
  unprivileged so dumps fall back to the login role's own `BYPASSRLS` — which
  works, and means the credential in `DATABASE_URL` reads every tenant all day.
  The hint is the three superuser statements that fix it.
- **failed** when neither can read past RLS, which is a `ocmgr backup` that
  refuses every night.

### restore-ready

Could this instance prove a backup if asked: `pg_restore` on PATH, `CREATEDB`
on the role in `DATABASE_URL` for the scratch database, and an age identity.

**Skipped** when there is no `OCMGR_BACKUP_PRIVKEY` — which is the *right*
answer, not a gap. ADR 0014 wants the private half off the machine holding the
backups, so the weekly proof belongs on a machine that holds the key away from
the backups, and by hand it is `ocmgr restore-test --privkey ./backup-key.txt`. What it must never be is a green tick, because
nobody has restored anything.

It **fails** in the opposite case: a private key in the environment of a machine
that is also the only place the dumps are. Both halves in one place is the
situation the encryption exists to prevent.

### outbound-events

`OUTPOST_URL` and `OUTPOST_API_KEY` — the two variables of the `events` profile
that this process reads for itself, alongside `OUTPOST_POSTGRES_PASSWORD`, which
`ocmgr migrate` reads to put a password on the role Outpost logs in as
(ADR 0017). **Skipped when `OUTPOST_URL` is unset**, which is most installs and
is not a fault: every event is still recorded into `outbound_events` and read
back with `ocmgr events list` or `GET /v1/events`, and delivery is the
optional half.

When it is set, the check asks five questions from where `doctor` is standing:

- **What is Outpost connecting to the database as?** `ocmgr_outpost`,
  whose entire privilege is USAGE and CREATE on the `outpost` schema (migration
  0039) — not the superuser, which is what it used to be and which meant a
  third-party container held BYPASSRLS over every tenant's rows. The check fails
  on a role that does not exist, on one that can bypass RLS, and on one still
  NOLOGIN because `OUTPOST_POSTGRES_PASSWORD` was never set.

- **Is Outpost there?** `OUTPOST_URL` is the service origin
  (`http://outpost:3333` inside the compose network) and OCMGR appends
  `/api/v1` itself. A service behind a prefix can use its full API base path.
  Keep the key in `OUTPOST_API_KEY`. The probes refuse redirects. Point it at the portal instead and the reply is an
  `index.html` with a 200, which surfaces downstream as "unexpected content type
  text/html" — a one-word mistake wearing a parser error's clothes. The check
  names it.
- **Is the key accepted?** `OUTPOST_API_KEY` is used twice — Outpost is started
  with it and the app authenticates with it — so the compose file reads one
  variable for both. A mismatch is a 401 on every publish and no delivery
  anybody is waiting for.
- **Does this workspace have a tenant?** Reported, never created: `doctor`
  changes nothing, and the first publish creates it. "No tenant yet" is `ok`.
- **Is every destination inside the delivery egress boundary?** Under
  `OCMGR_EGRESS_PRIVATE=deny`, and with `DATABASE_URL`, it asks about every
  workspace (their ids through the sweeper role, each tenant's destinations
  from Outpost) and fails naming each enabled queue destination as
  `workspace/destination (type)`, without disabling anything. Without
  `DATABASE_URL` it asks about the `OCMGR_WORKSPACE` workspace alone.

A URL with no key fails outright; it is the one shape where staying quiet leaves
an operator believing webhooks are on. What the check *cannot* see is
`DESTINATIONS_WEBHOOK_MODE`: that is Outpost's own variable, set to `standard`
by `deploy/docker-compose.yml` so that deliveries are signed the way
[docs/events.md](events.md) tells a subscriber to verify them, and Outpost does
not report its own configuration. A hand-rolled Outpost has to be read.

`ocmgr doctor --init --with-events` generates the six secrets the profile
needs; without that flag they are written commented-out, like every other value
`--init` has nothing sensible to default to. The profile refuses to start
without them — a one-shot `events-preflight` container names every one that is
missing, and everything else in the profile waits on it — but the *base* stack
is unaffected either way, which is the point of doing it there rather than in
Compose's own interpolation.

### trusted-proxy

`OCMGR_TRUST_PROXY` against the proxy that is actually in front (ADR 0024).
It is the one check that cannot be answered by reading configuration, so it
makes a request to `${OCMGR_PUBLIC_URL}/healthz?whoami=1` from wherever
`doctor` is standing and reports what the instance made of it.

The variable is a **hop count** — `1` when one reverse proxy terminates TLS (the
`tls` profile's Caddy, Render's load balancer, your own nginx) — or a
comma-separated **list of the proxies' addresses and CIDR ranges** when those are
fixed. Unset means nothing is in front, and then no `X-Forwarded-For` is read at
all.

It decides who a request is *from*, and that is what the unauthenticated
rate-limit bucket is keyed on. Both wrong answers are silent:

- **Unset behind a proxy**: no client address resolves, every caller in the world
  shares one bucket, and one key-guessing loop answers 429 to everybody trying to
  sign in. The check fails and names the number to use.
- **Set with nothing in front, or set to more hops than arrive**: a caller
  chooses its own bucket by sending a header, or no address resolves at all. The
  check fails and says which.

Passes on a loopback instance with nothing in front, where the peer address is
the client. `ocmgr serve` prints the same decision as `proxy: …` on boot.

### link-host

Tracked links (ADR 0046), and **skipped** while `OCMGR_LINKS` is off, which is
every install that never set it. With it on, every domain in
`OCMGR_LINK_POOL_HOSTS` must answer `https://<host>/healthz` as *this*
instance's link host: DNS points at the instance, a certificate is served for
the name, and the answer is `{"service": "ocmgr-links", "instance": …}` with
the fingerprint of this `OCMGR_PUBLIC_URL`. A pool domain serves nothing else
of the app — links, `/healthz`, `/robots.txt` and a plain root page, or a
redirect to `OCMGR_LINK_POOL_ROOT_URL` when that is set.

```sh
curl -s https://goto.community/healthz     # {"status":"ok","service":"ocmgr-links",…}
ocmgr doctor --json | jq '.checks[] | select(.name == "link_host")'
```

It fails naming each host that did not answer over HTTPS, answered as
something else, or answered for another instance's public URL. Fix: point the
domain at the instance and add a certificate — `fly certs add <host>` on Fly, or a site block in the Caddyfile on the `tls` profile
([docs/hosting.md](hosting.md#link-domains)). With no pool hosts it passes:
links then live on the instance host at `/l/<slug>`.

### signing-in

Four checks about whether people can get in, and they are the four ways it goes
wrong quietly.

**`auth_secret`** — `OCMGR_AUTH_SECRET` signs every session cookie.
Skipped when it is unset, because an instance reached by API key alone is a
supported way to run this and its web UI says so rather than showing a sign-in
form nothing answers. It *fails* on a value that ships in this repository, or
one short enough to have been typed: a guessable signing key is a forgeable
session. `ocmgr doctor --init` generates one.

**`smtp`** — where a magic link goes. Skipped when `SMTP_URL` is unset, and the
detail line says what happens instead: the link is printed to the server log
under a banner (`docker compose logs app`), which is fine for one operator and
no good at all once somebody who cannot read the logs needs to sign in. It does
not log in to your mail server; `doctor` runs when things are broken, and a
check that opens a connection to somebody else's SMTP is a check that hangs.

**`cookie_security`** — the scheme in `OCMGR_PUBLIC_URL` against the
cookie flag it implies. `packages/auth` derives `Secure` from that URL, so the
two cannot disagree; what this checks is that the URL is the one people
actually type. Both wrong answers are silent: on https with a non-`Secure`
cookie the session travels in clear over any redirect to http, and on plain
http with a `Secure` cookie sign-in appears to work while the browser drops the
cookie, landing the person back on the sign-in page with nothing in any log.
`localhost` and `127.0.0.1` over http pass, because that is what a browser
wants there.

**`auth_role`** — `ocmgr_auth` exists, can reach every `auth_*` table, and
can reach nothing else. That grant is what stands in for the row-level security
those tables cannot have, so a grant beyond them is the finding: it would mean a
bug in the sign-in path could read the graph. The list grew with the
authorization server (ADR 0009): the seven sign-in tables, plus the eight the
OAuth provider and the JWT plugin own.

### agent-auth

**`agent_auth`** — whether an MCP client can actually connect. Four things have
to be true and every one of them fails silently:

1. `OCMGR_PUBLIC_URL` is **https**, or a loopback address for local
   development, **and is an origin with no path**. MCP 2026-07-28 and RFC 9728
   both require the https of an authorization server, and a bearer token on
   plain http is a bearer token anybody on the path has. This is the one
   difference from `cookie_security`, which passes a plain-http instance behind
   somebody's own proxy: a cookie can be scoped, a token cannot.

   The no-path rule is the same failure seen from the other side. Every
   identifier the authorization server publishes is derived from this string,
   and a path moves both `.well-known` documents to addresses this instance
   does not serve (RFC 8414 §3.3) — so `https://example.com/ocmgr` is an
   instance that looks healthy and cannot be connected to. `createAuth` refuses
   it by name at boot rather than letting that happen. Serve OCMGR at the
   root of a host or a subdomain.
2. `/.well-known/oauth-authorization-server` answers at the **root** of that
   URL. That is where a client looks, and a proxy rule or a CDN that filters
   `/.well-known` is the usual reason it does not.
3. The `issuer` in that document is the URL it was fetched from. RFC 8414 §3.3
   makes a client check it, so a trailing slash, a stray port or http against
   https is a connector that fails at its first step.
4. The `jwks_uri` names `/auth/jwks` on the configured public URL and answers
   directly with at least one key. Access tokens are
   JWTs verified against that key set, and its absence looks like "the token is
   invalid" at `/mcp/{workspace}` while the authorization server itself is
   perfectly healthy.

All four are checked over the public URL rather than against the process,
because that is where Claude.ai will be standing. Skipped when there is no
`OCMGR_AUTH_SECRET`: an instance reachable by API key alone is a supported
way to run this, and an agent connects to it by holding a key.

`docs/mcp-connector.md` is the other half — what a community manager does, and
what they are agreeing to.

### signing-key

**`signing_key`** — whether the instance can still *sign* a token. This is the
one thing about the authorization server that `agent_auth` cannot see, because
`agent_auth` asks from outside and the answer is not visible from there.

`/auth/jwks` publishes the **public** half of the signing key, and that column
is stored in the clear. The **private** half, in the same `auth_jwks` row, is
encrypted with `OCMGR_AUTH_SECRET`. So the two halves fail apart: change
that secret and the public key set keeps answering `200` with a key in it while
every attempt to mint a token throws `Failed to decrypt private key` inside the
JWT plugin.

An instance in that state boots, answers `/healthz`, serves both discovery
documents and passes every other check in this list. What it cannot do is sign
anybody in or let any agent connect. This check is the one that says so.

**Rotating `OCMGR_AUTH_SECRET` is therefore not a routine operation.** It
is the encryption key for the signing key, not just a session salt, and there is
no re-wrap step: the old value is the only thing that can read the existing row.

- **If you still have the old secret**, put it back. Nothing was lost.
- **If you do not**, the key is unrecoverable. `delete from auth_jwks;` makes
  the plugin mint a fresh one on the next request. The cost is that every live
  access token and every session is invalidated at once: everybody signs in
  again, and every connected agent has to be reconnected from
  Settings → Access → Agents & connectors. Sessions and tokens are the only casualties —
  API keys are hashed secrets rather than JWTs and are unaffected, as is every
  row of the graph.

The same failure reaches an instance nobody rotated anything on: restoring a
database backup into an environment holding a different secret, or running two
replicas whose `.env` files disagree, are both this. One `.env` at `deploy/.env`
is what keeps the second from happening.

Skipped, rather than failed, when there is no `OCMGR_AUTH_SECRET` at all —
an instance reachable by API key alone signs nothing — and when the public URL
is one an authorization server cannot run at, because `agent_auth` has already
said which part of it to fix.

### vault

`doctor` checks each stored workspace canary with its master key. It skips only
when neither stored workspace keys nor `OCMGR_MASTER_KEYS` exist. Missing keys,
changed key material and invalid ciphertext fail the check without printing
secrets. On a fresh install run `ocmgr doctor --init --out deploy/.env`, back up
`OCMGR_MASTER_KEYS` separately, restart the application, then run
`ocmgr doctor --json`.

On shared hosts, use `--secret-file /private/path/credentials.json` on connection
create or update. The file contains a JSON object mapping input names to non-empty
strings (for example, `token` and `webhookSecret`). Have your secret manager write
it outside the repository with owner-only permissions (`chmod 600`); do not type
secret values into shell commands. Use `--secret-file -` for piped or redirected
JSON instead:

```sh
ocmgr connection create --kind github --config '{"org":"example"}' --secret-file /private/path/credentials.json --json
ocmgr connection update <id> --secret-file - --json < /private/path/credentials.json
ocmgr connection show <id> --json
ocmgr connection verify <id> --json
```

Check that show lists the expected credential names and verify returns `ok: true`.
Responses report names only. File input cannot be combined with `--secret` or
`--credentials`; interactive terminal stdin is refused to avoid echoing values.
The older `--secret name=value` and `--credentials '<json>'` forms remain supported,
but expose values in process arguments and potentially shell history. Do not use
those forms for secrets on shared hosts. File input preserves strings exactly,
including whitespace inside JSON values. Environment variables remain the
fallback for individual missing inputs on single-tenant installations.

To remove one stored credential without changing its siblings, send a JSON null
on update. This command contains only the input name, not a secret value:

```sh
ocmgr connection update <id> --credentials '{"webhookSecret":null}' --dry-run --json
ocmgr connection update <id> --credentials '{"webhookSecret":null}' --json
ocmgr connection show <id> --json
ocmgr connection verify <id> --json
```

Check that show no longer lists `webhookSecret`; the dry run reports the resulting
names but changes nothing. The same patch works through `--secret-file`, REST
`PATCH /v1/connections/{id}` with `{"credentials":{"webhookSecret":null}}`, and MCP
`update_connection` with `{"id":"<id>","credentials":{"webhookSecret":null}}`.
REST/MCP require admin access. Null is accepted only on update; empty strings are
still refused, and `--secret token=null` stores the literal string `null`.
Removing an absent input is a no-op. Removing a stored input invalidates the last
verification, but preserves the connection, cursor and ingestion history. Removing
the last input leaves no credential ciphertext; workspace keys and canaries stay.
This removes OCMGR's stored copy, not the provider's token: revoke leaked tokens
at their provider too. A missing stored input can fall back to its environment
variable, so remove that fallback as well if the input must no longer be used.
Run verify to check the resulting configuration; missing required inputs may fail.

## Source app callbacks

Authorization attempts expire after ten minutes. Consuming one clears its
stored encrypted verifier and app binding before contacting the provider;
replaying a callback remains refused even when that provider request fails.
Attempt metadata is kept for thirty days after expiry, then removed by the
hourly `oauth.sweep` job. Older consumed attempts and abandoned attempts lose
any remaining ciphertext when pruned. Observations and audit history are not
part of this cleanup.

Run a core/all worker (`ocmgr worker --queues core`, `ocmgr worker`, or
`ocmgr serve --embedded-worker`) for retention to run. A pieces-only worker
or enqueue-only API process does not perform cleanup. After minute 23 of the
hour, inspect the completed job:

```sh
ocmgr jobs ls --queue oauth.sweep --state completed --json
```

Large backlogs drain over successive hours, at most 20,000 attempts per run.
If no completed job appears, inspect `ocmgr jobs ls --queue oauth.sweep --json`
and the worker logs. A database or lock-timeout failure rolls back that batch;
the next scheduled run tries again. See ADR 0026.

Creating the customer's GitHub or Slack app requires browser sign-in, a configured vault and a public HTTPS `OCMGR_PUBLIC_URL` reachable by the vendors. Loopback is unsuitable for their event deliveries. Keep this URL stable: it is rendered into app manifests and OAuth redirect URIs. Source connection callbacks use `/connect/github/manifest` for GitHub App conversion and `/connect/slack/callback` for Slack installation, separately from `/auth/callback/github` and `/auth/callback/slack` used for sign-in. Run `ocmgr doctor --json`, then follow [Creating the customer's app](connectors.md#creating-the-customers-github-or-slack-app); finish with `ocmgr connection verify <id> --json`.

### Judgment

`judgment` is skipped without `TYPESAFE_API_KEY`. With a key it lists models,
without sending community data, and fails if verification is refused.
`TYPESAFE_JUDGMENT_MODEL` defaults to `jev-latest`;
`OCMGR_JUDGMENT_CAP_CALLS` defaults to 20000 per workspace per month for each
purpose. Zero sends nothing. Never combine a real key with `OCMGR_JUDGMENT_FAKE=1`.

## Activity charts in the web app

The review comparison’s 90-day strip and member overview’s twelve-week Glance
read complete per-source weekly counts in one request per member. Counts have
no event cap; older bars include every contribution in the window. A review
merge refreshes both members’ counts; unrelated members’ cached summaries stay
warm. The Activity tab still pages through individual contributions.

To inspect the same counts outside the browser, run
`ocmgr activity summary --member <memberId> --days 90 --json`.
For a reproducible window, add `--until 2026-10-01T12:00:00Z`. The response names
the window bounds and returns oldest-first seven-day buckets per source; the
oldest bucket may be shorter than a week.

## Enterprise SSO (OIDC or SAML)

SSO is available on every plan. An owner configures one OIDC or SAML provider per
workspace. People authenticated on its verified corporate domain join as members,
or viewers if configured. Existing memberships keep their role. Email-link
sign-in remains available unless an owner turns on Require SSO (below). A domain belongs to
one workspace per Datum instance; separate cells can each verify it.

1. Add the domain: `ocmgr sso domain add example.com --json`. Publish the
   returned `txt.name` (`_datum-verify.example.com`) and `txt.value`
   (`datum-verify=<32 lowercase hex characters>`) as a DNS TXT record. Some DNS consoles
   append the zone automatically: enter only the name relative to the zone there.
2. Run `ocmgr sso domain verify example.com --json`. Wait for status `verified`.
   Freemail domains and domains verified by another workspace are refused.
3. Create the IdP application as described below. Use scopes `openid email profile`
   and the authorization-code flow. Set its client ID and secret at the terminal:

   ```sh
   # Read the secret without putting its value in shell history or argv.
   read -rs SSO_SECRET
   printf '%s' "$SSO_SECRET" | ocmgr sso provider set \
     --issuer https://idp.example.com --client-id YOUR_CLIENT_ID \
     --client-secret-stdin --preset oidc --domain example.com --json
   unset SSO_SECRET
   ocmgr sso provider show --json
   ```

4. Copy `redirectUri` from the show result into the IdP application's allowed
   redirect URIs. It is `https://YOUR_DATUM_HOST/auth/sso/callback/PROVIDER_ID`;
   use the exact value, including its provider ID. Then run
   `ocmgr sso provider test --json`. Confirm `issuerMatch` and the discovery
   endpoints. Discovery checks configuration; complete a browser sign-in to
   verify the client secret and your IdP's assignment policy.
5. Turn it on with `ocmgr sso provider set --issuer https://idp.example.com
   --client-id YOUR_CLIENT_ID --enable --json` (on one line). The stored secret
   is kept when `--client-secret-stdin` is omitted. Use `--disable` to stop
   offering it on the sign-in page; owner test URLs still work and can join
   people on the verified domain. New providers are disabled until enabled.
6. Optionally run `ocmgr workspace settings set --sso-default-role viewer --json`.
   `member` is the default. SSO never assigns owner or admin.

For Okta, open Applications → Create App Integration → OIDC → Web Application.
Enable Authorization Code, assign the permitted people/groups, and copy Client ID
and Client secret from General. Find the issuer in Security → API → Authorization
Servers (use the issuer of the authorization server you selected, often
`https://YOUR_ORG.okta.com/oauth2/default`). Use preset `okta`.

For Auth0, create an application of type **Regular Web Application**. Copy its
Client ID and Client Secret from Settings, and use preset `auth0` (`--preset auth0`).
Use the issuer exactly as discovery reports it, including its trailing slash:
`https://YOUR_TENANT.REGION.auth0.com/`. After saving, copy Datum's `redirectUri`
into **Allowed Callback URLs** and save the Auth0 application. Complete a test
sign-in with an assigned user whose email matches the verified domain.
Auth0's Client Secret (Post) setting works with `--token-auth post` if discovery
advertises both methods and the application's setting requires Post.

For Microsoft Entra ID, open App registrations → New registration and choose
accounts in this organisational directory. Under Authentication add a Web redirect
URI. Copy Application (client) ID from Overview, and create a client secret under
Certificates & secrets; copy its **value**, not its identifier. Use the tenant's
v2 issuer `https://login.microsoftonline.com/TENANT_ID/v2.0`. The shared
`common`, `organizations` and `consumers` issuers are refused. Request
`openid email profile`, configure email claims for the assigned users, and use
preset `entra`. The asserted email must match the verified domain exactly.

For Google Workspace, configure an Internal OAuth consent screen in the Google
Cloud project, then create a Web application OAuth client under APIs & Services →
Credentials. Copy its client ID and secret, register the exact redirect URI, and
use issuer `https://accounts.google.com`, scopes `openid email profile` and preset
`google`. Restrict application access to the intended Workspace users in the
Google Admin console. Datum checks the signed Google hosted-domain claim (`hd`)
against the verified domain before creating or linking an account.

For Other (OIDC), set an optional display name of up to 40 characters in the
connection form or with `--display-name "Acme Login"`. The sign-in button then
says “Continue with Acme Login”; an explicit name takes precedence over a preset.

Token authentication is discovered through the pinned OIDC transport: Basic when
advertised (or when methods are absent), otherwise Post when advertised. Use
Advanced → Token authentication or `--token-auth basic|post` to match a provider's
application setting. Show/read returns `tokenAuth` (the selected method) and
`tokenAuthOverride` (null for automatic). REST/MCP accept `tokenAuth: null` to
restore discovery and `displayName: null` to clear a custom label; omitted fields
retain their saved values. At the terminal, `--token-auth auto` restores discovery
and `--display-name ""` clears the name. Metadata edits preserve the encrypted client secret.

The provider show/read APIs return `clientSecretSet`, never the secret. To rotate,
replace the secret at the IdP and run the same provider set command with the new
secret on stdin. Changing issuer, client ID or domain requires removing the old
provider first; a new provider gets a new callback URI. Remove a provider with
`ocmgr sso provider remove --json`, then remove an unused domain with
`ocmgr sso domain remove example.com --json`. Keep `OCMGR_AUTH_SECRET` backed up
separately: it encrypts SSO secrets as well as signing keys.

Owners can also configure this in Settings → Security. Add a domain, copy its
TXT record and check it, then set up a provider. Saving a connection first
produces the redirect URI to register at the IdP. Test sign-in opens a new tab;
the sheet confirms discovery only, so complete the sign-in before returning
to choose **Show on sign-in page**. Choose **Remove provider** to stop new SSO sign-ins. DNS checks continue every 30 seconds while Security is open;
there is no server-side DNS sweeper. The page omits domain dates and last sign-in
times because the API does not expose them.

The sign-in page checks the entered email domain and offers the configured IdP
only when its provider is enabled. Owners can still request an email link.
API clients can call
`GET /auth/sso/lookup?domain=example.com`, then POST `/auth/sign-in/sso` with the
returned `providerId` and `callbackURL: "/"`, retaining cookies and following the
returned authorization URL. The test result's `signInUrl` starts this browser flow directly.

#### SAML 2.0

Verify the corporate domain as above. In Settings → Security → Set up SSO,
choose **SAML 2.0**. Supply the IdP metadata URL, choose **Paste XML instead**,
or **Enter manually** with its SSO URL, entity ID and public signing certificate.
Set an optional display name (up to 40 characters); the default button is
**Continue with SSO**. The email attribute defaults to `email`, with an
emailAddress NameID as fallback. Account identity remains the provider's NameID.

The equivalent terminal setup is:

```sh
ocmgr sso provider set --protocol saml --metadata-url https://idp.example.com/metadata --display-name 'Acme Login' --json
ocmgr sso provider show --json
ocmgr sso provider test --json
```

Use `--metadata-file /path/to/idp.xml` instead of `--metadata-url` for pasted
metadata. Manual setup uses `--entry-point`, `--idp-entity-id` and
`--certificate-file`; `--email-attribute mail` changes the attribute mapping.

A new SAML provider is saved disabled. Copy the returned `saml.acsUrl`,
`saml.entityId` and `saml.metadataUrl` into the IdP. Choose emailAddress NameID,
and sign the response or assertion with SHA-256 or stronger. Do not enable
encrypted assertions or require signed AuthnRequests. Open the diagnostic's
`signInUrl` and complete sign-in. Then choose **Turn on SSO**, or run:

```sh
ocmgr sso provider set --protocol saml --enable --json
```

`show` returns the IdP entity ID, SSO URL, each signing certificate's SHA-256
fingerprint and expiry, source URL and last refresh time. A certificate expiring
within thirty days produces a warning; expired certificates are refused at save
and test, and an expired key no longer verifies sign-ins. For rotation choose **Refresh metadata**, or run:

```sh
ocmgr sso provider set --protocol saml --refresh-metadata --json
ocmgr sso provider test --json
```

Refresh retains the provider ID when the IdP entity ID matches. For XML or manual
setup, supply the replacement XML or certificate instead. Remove the provider
before changing protocol, entity ID or domain. Refresh is never automatic.
Metadata URLs must be public HTTPS, with no redirects, at most 100 KiB and a
ten-second timeout. XML with DOCTYPE/entities or multiple IdPs is refused.

In Security, open the saved provider and copy its **Sign-in start URL**. At a
terminal it is `.provider.startUrl` in `ocmgr sso provider show --json` (the same
field `get_sso_provider` and `GET /v1/sso/provider` return). For
Okta OIDC, paste it as **Initiate login URI** and set **Login initiated by** to
**Either Okta or App**. For Auth0, use **Application Login URI**. For Microsoft
Entra ID, use **Home page URL** under **Branding & properties**. Google Workspace
OIDC has no tile setting.

SAML app tiles, including Google Workspace, work by returning to Datum, which
discards the unsolicited response and starts a fresh SP-initiated request. Only
responses to those requests are accepted. Unsigned responses, SHA-1, expired
assertions and replay are refused. SLO is not offered. The sign-in window is
fifteen minutes, allowing time for account setup at the IdP. If it expires, use
**Start again** on the error page. A domain mismatch names the verified domain
that the provider is configured for.
Signing in through a workspace's SAML provider skips Datum two-factor for that
workspace only. Other memberships still follow their own factor policy.

## Authenticator app and recovery

Open the account menu → **Account** → **Authenticator app → Set up**. Scan the
QR with your authenticator (or copy the manual key), enter its six-digit code,
then download or copy the ten backup codes and confirm you saved them. QR
creation happens in your browser. Store the codes somewhere you can reach
without your phone; each works once.

Sign in again when Account asks you to: factor changes and viewing codes need
a session less than ten minutes old. **Regenerate** replaces all old backup
codes. At sign-in, **Use a backup code** recovers access when your phone is
unavailable. **Trust this device for 30 days** skips the code on that browser;
using it renews that period. Workspace SSO sign-ins skip Datum's factors.

If you lose both the phone and codes, ask a workspace owner to open **Settings
→ Members → Reset two-factor** for your account. This ends all your sessions
and revokes your old authenticator, passkeys, codes and trusted browsers. A local
operator can perform the same recovery:

```sh
ocmgr admin user reset-two-factor --email person@example.com --json
```

Browser recovery requires a recent owner sign-in and ownership of every workspace the person belongs to. An instance operator can use the terminal command above for a shared account.

Owners can enable **Settings → Security → Require two-factor for people who
don't use SSO**. People who use another workspace’s SSO provider also need to verify a factor before opening this workspace. API
keys and previously authorized agent tokens keep their existing access.


### Require single sign-on

After testing and enabling the provider, open Settings → Security and turn on
**Require SSO for <domain> addresses**. Confirm the domain and provider shown.
People with that exact email domain must use its SSO provider; owners of this
workspace can still use an email link or passkey. Existing sessions signed in another way
are ended immediately, and the confirmation toast reports the count. An owner
of another workspace has no exemption. Subdomains are separate domains.

For OIDC, keep the saved issuer and client ID:

```sh
ocmgr sso provider set --issuer "$SSO_ISSUER" --client-id "$SSO_CLIENT_ID" --require-sso --json
ocmgr sso provider show --json
```

For SAML:

```sh
ocmgr sso provider set --protocol saml --require-sso --json
ocmgr sso provider show --json
```

Confirm `.provider.requireSso` is true and read `.sessionsEnded` and
`.agentConnectionsEnded` from the set result. Turning the policy on also
disconnects the agent connections (Claude, ChatGPT, Cursor…) of the people it
signs out; they reconnect by adding the connector again and signing in through
SSO on the consent page. Use `--no-require-sso` to allow other methods again. A disabled provider
or unverified domain cannot require SSO. Disabling or removing the provider, or
its domain becoming unverified, clears the requirement. Email requests from
affected non-owners receive a Continue button to SSO; HTTP responses do not
reveal accounts. Old email links and social sign-ins fail with a local SSO retry.

API keys are unaffected: they are workspace credentials an owner issues, not a
person's sign-in. Agent connections made after the switch keep working. Terminal `admin user create`
still creates accounts and memberships; `.signInUrl` points to SSO for affected
non-owners and remains an email link for owners. With [SCIM provisioning](scim.md), IdP deactivation ends access and active sessions in that workspace. Without SCIM, IdP deprovisioning alone does not end existing Datum SSO sessions. SLO remains deferred. Sessions last
30 days with daily sliding refresh. Remove the workspace membership to end that
user's sessions active in the workspace.

### Passkeys

On your workspace's sign-in page, **Sign in with a passkey** signs you in without
an email link. Unlock the passkey with your fingerprint, face or device PIN.
A passkey also counts for Require two-factor. After an email link, choose
**Use a passkey** on the “One more step” screen, or use a backup code.

To add one, sign in again, open **Account → Passkeys → Add passkey**, and follow
your browser's authenticator prompt. Save the ten backup codes if shown and
confirm that you saved them. To add another passkey after an SSO sign-in, sign
in with an existing passkey or complete an email-link sign-in with your factor.
Adding an authenticator app keeps your unused backup codes. You can keep
another passkey on a second device for recovery.
The row shows its name, added date, last use and “Synced” or “This device”. Use
**Rename** to label it or **Remove**, then confirm, to revoke it. Removing an
authenticator app keeps passkeys working, and removing one passkey keeps any
other factor working. Removing the last factor also removes backup codes.

WebAuthn needs **HTTPS or localhost** and a browser that supports
`PublicKeyCredential`. The relying-party ID is the hostname of
`OCMGR_PUBLIC_URL`, not `ocmgr.com`, and the origin is pinned to that configured
URL. Keep that hostname stable: changing it orphans existing passkeys; people
must recover through an email link plus another factor/backup code or owner
reset, then register new passkeys on the new hostname. Private keys never reach
Datum. Passkeys are available on the workspace cell, not `login.ocmgr.com`.

Require SSO takes precedence. Affected non-owners cannot register or sign in
with a passkey. Workspace owners can still use an email link or passkey for
break-glass access. If all passkeys and backup codes are lost, use **Settings →
Members → Reset two-factor** (an owner of every workspace the person belongs to)
or `ocmgr admin user reset-two-factor --email person@example.com --json` at the
terminal. Reset removes every passkey, authenticator, backup code and trusted
browser and ends all sessions. CLI JSON includes `passkeysRemoved`.

## Extra workspaces

An owner adds a workspace from **New workspace…** in the workspace switcher.
At a terminal on the instance, the equivalent is:

```sh
ocmgr workspace create --name "Another community" --from <workspace-id-or-slug> --owner-email <you> --json
```

The email must belong to an existing user who owns the source workspace. The new
workspace shares its billing plan; nothing else is copied: sources, settings,
members and SSO remain separate. SSO stays in its original workspace; sign in
to the new workspace by magic link.

`OCMGR_MAX_WORKSPACES` counts every workspace on the instance, including the
first. Managed cells set it to `3`; unset means unlimited. At a terminal,
omitting `--from` creates a root workspace with its own plan. Omitting
`--owner-email` adds no owner member. The same cap applies to terminal creation.
