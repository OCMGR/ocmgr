# AGENTS.md

Instructions for coding agents working in this repository. `CLAUDE.md` points here.

## What this project is

OCMGR is an open-source (Apache-2.0) community identity graph: connectors ingest members and activity, a matcher links identities into members with a human review queue, activity routes to Slack or Microsoft Teams, and the graph is exposed over REST, MCP and outbound events. See [the contributor guides](docs/README.md) for development and testing. ADR numbers refer to the maintainers’ decision records.

**Forty-one connector kinds exist today**, grouped as `community`, `developer`, `data`, `enrichment` `crm-warehouse` and `analytics` by the registry: `github`, `slack` (the Web API), `tightknit` (standalone activity logs), `slack-workflows` (one selected workflow app execution stream), `teams` (Microsoft Teams roster and routing through delegated Graph access), `slack-export` (a ZIP), `discourse` (an admin API key), `vanilla`, `bevy`, `gainsight-cc`, `gradual`, `bettermode`, `circle`, `flarum`, `verint` (native community APIs), `dev` (a DEV organization), `stackoverflow` (tags), `meetup` (a group), `luma` (a calendar), `discord` (a server), `enrichment` (BYO PDL, Apollo or a catalogue-mapped provider MCP), `piece:hubspot`, `piece:reddit`, `piece:posthog`, `piece:zoom` (webinar or Zoom Events registrations and attendance, with session attendance), `piece:calendly` (bookings), `piece:youtube` (video comments), `piece:typeform` (form responses) (reviewed Activepieces mappings) and `piece:salesforce`, `piece:snowflake`, `piece:postgres`, `piece:s3`, `piece:google-sheets` (the same, write-only: a sink's credentials live on one of these and nothing ingests from them) and `bigquery` (write-only reviewed warehouse adapter, service account JSON) and `amplitude`, `segment`, `mixpanel`, `posthog-analytics` (write-only product analytics, vault project keys) and `generic` (JSON push or webhook receive) and `commonroom` (reconciled historical migration) and `csv` (a file or a directory, read through a catalogue mapping), plus `fixture-*` stand-ins for the synthetic community. The messaging paths are Microsoft Teams (`packages/connectors/registry/src/teams.ts`) and the Slack Web API connector with `chat:write`, `im:write` and `packages/connectors/slack/src/chat.ts`. Sinks also write CRM and warehouse records through reviewed piece actions (ADR 0031), and Outpost delivers outbound events (ADR 0017). The generic webhook/push source has durable intake, log inspection and replay. The Activepieces pieces host executes isolated subprocesses, with pins and samples in `packages/connectors/catalogue/{pieces,sinks}` — a piece named by a mapping in *either* directory is an installable kind, and a reviewed release may carry runtime dependencies (ADR 0028); `ocmgr connection create --kind` is the list that is true. Generic pushes use `POST /v1/sources/{id}/push`; Common Room pushes retain their compatibility surface (ADR 0022).

**Two things on the read side are derived rather than ingested**, and both are
easy to mistake for facts a source reported. **Organisations** are worked out
from non-enrichment corporate email domains and GitHub org memberships
(freemail excluded) into
a materialised `organisations` / `organisation_members` pair, rebuilt by
`ocmgr organisations rebuild` and refreshed incrementally on every profile
recompute; `employees` is nullable and only a domain-matched BYO enrichment result fills it, because a headcount
comes from a BYO enrichment provider or it does not exist. A HubSpot connection with
`crmClears: retract` stops an explicitly cleared address counting (ADR 0045). **"Team"** is the
customer's own staff — a *verified* email on a `workspace_settings.team_domains`
domain, or the reserved `team` tag — and every headline count in the product
means the community with them left out — Organisations included: its rows,
its counts and its pages recount without the team unless `team: true` is
asked for, and a company only staff work at is not listed (ADR 0036). A member
whose every account Slack's own user list says is a bot is also left out of those
counts once `ocmgr members classify-non-persons` has run, though they are not team:
`isOutsideCommunitySql` is the count's test, `isTeamMemberSql` still means staff.
Neither reaches the matcher.
`packages/engine/src/{organisations,team,provenance}.ts` and the "Who counts as
the community" section of `https://ocmgr.com/docs/members` are the long versions.

## Ground rules

1. **Nothing is web-only.** Every capability must exist as a REST route, a CLI command (`--json`) and an MCP tool. CI enforces a parity matrix in both directions — a tool with no command, and a route under `/v1` or `/auth` with neither — so add to `CLI_WITHOUT_TOOL` or `REST_WITHOUT_TOOL` (`packages/mcp/src/parity.ts`) only with a reason. Signing in is the standing exception: a browser flow with redirects and cookies is not something an agent completes, and the terminal path to the same outcome is `ocmgr admin user create`.
2. **Nothing destructive.** Merges are links; splits remove links; observations are append-only (the DB rejects UPDATE/DELETE). The observation history's only destructive path is `redact_member()` for erasure requests — which also nulls the payload of every retained `inbound_events` row it can attribute to the erased member, because that transport copy is what a source actually sent about them (ADR 0007's amendment, ADR 0021's). Inbound transport rows expire after 14 days (ADR 0057) through a narrowly granted sweeper (ADR 0021). OAuth-attempt rows are retained for 30 days after `expires_at`, then pruned by the same restricted role; consumption clears their encrypted verifier/binding immediately (ADR 0026). Sink event receipts with no retained delivery are pruned 30 days after consumption by the same role (migration 0092). Sink deliveries superseded by a newer row for the same sink and subject (same far ID unless the old ID is null) are pruned hourly during `sync.sweep`, at most twenty batches of 1,000 through `db.sweeper()`, only when terminal, last updated more than 90 days ago, without open analytics deletion work, and behind the sink event watermark (or absent from the ledger with no unfinished backfill). The newest row per subject and distinct far ID, all redact/merge/dissolve actions, permanent retry keys, evidence needed for erasure windows, analytics identity and organisation cleanup, Outcomes test events (erasure removes their entry ID and result), workflow and outreach events (erasure removes source references and workflow metadata but keeps each warehouse key, type, time and holder for tombstones), and every S3-mapping row that may have written an object (erasure overwrites that object by its key) remain; a restrictive database policy enforces age and terminal state (migrations 0343–0344). Tool idempotency receipts expire after 30 days and are pruned by the restricted sweeper during `oauth.sweep` (ADR 0041), except `webhook:delivery` rows, which never expire: one per signed GitHub, Discourse, Vanilla or generic delivery, holding the connection ID, a digest, the receipt ID and a time, so a repeat of a delivery is still a duplicate after the 14-day inbound sweep. Anonymous tracked-link clicks (no recipient token) are kept 13 months, then the same restricted role deletes each closed day per link and inserts its totals into `link_click_days` during `links.compact`; personal clicks go only with their member (migration 0236, ADR 0046). Act journal rows expire after 30 days through the restricted sweeper during `oauth.sweep`; erasure nulls their redacted results but keeps accounting ids (ADR 0047). Feedback about Datum (`agent_feedback`) is deleted one year after it was sent, by the same role during `oauth.sweep`, twenty batches of 1,000 (migration 0409). The copy emailed to `OCMGR_FEEDBACK_EMAIL` is not Datum's to delete. Expired `ephemeral_refs` are deleted by the restricted sweeper during `oauth.sweep`, with their own twenty batches of 1,000; matching member erasure deletes them too (ADR 0047). Expired IdP assertion receipts (`auth_trusted_issuer_jti`, including validation clock skew) are pruned during `oauth.sweep` through a fixed expiry-only function available to the restricted sweeper, twenty batches of 1,000 (ADR 0056). Held destination delivery receipts expire 30 days after their hold resolves; `oauth.sweep` prunes up to twenty batches of 1,000 through the restricted sweeper, atomically preserving outcome counts on permanent `destination_holds` rows (migration 0324). Unresolved holds are retained. Destination usage receipts expire strictly after 90 days on the database clock, enforced by restrictive RLS; after committing each workspace rollup, `usage.rollup` prunes through the restricted sweeper in up to twenty separately committed batches of 1,000 (ADR 0057). Derived counts stay 25 months in `usage_days`. Outpost's own `outpost.events` and `outpost.attempts` transport copies expire after 14 days through the separate retention container as `ocmgr_outpost` (not the core sweeper): up to twenty expired daily partitions per table per sweep are atomically detached/dropped, only when their actual upper bound is older than the cutoff; bounded deletes (default fifty batches of 1,000 per table) cover defaults, partial boundary days and attempts whose original `event_time` has expired. Busy DDL retries on the next sweep. Populated default days remain until ordinary expiry; no automatic truncation or live-row relocation. The hourly `events.retention` job deletes outbound ledger events older than 90 days only after publication is terminal and pending MCP, routine and segment-card work and unresolved destination holds no longer need them. A workflow dispatch keeps its outbound event until the dispatch expires. It checks every sink watermark, including disabled and archived sinks: ordinary events have a 180-day maximum sink hold; `member.redacted` and `organisation.dissolved` have no sink-hold age cap. Through `db.sweeper()`, at most twenty batches of 1,000 delete dependent usage receipts (once they are 90 days old), publications, events and empty old commit rows, with RESTRICTIVE age policies. MCP replay cursors do not hold retention. Outbox receipts (`outbox_deliveries`, a projection of delivery-service attempts holding IDs, codes and states, never bodies or payloads) and their per-tenant scan positions (`outbox_scans`) expire 14 days after they were first recorded or last checked; the minutely `events.outbox` job prunes up to twenty batches of 1,000 through `db.sweeper()`, with RESTRICTIVE age policies (migration 0359). Workflow dispatches and attention notifications expire after 14 days. Runs and steps expire with their dispatch (migration 0375). Gateway policy requests expire 90 days after they were decided or expired, closed attention items (with their occurrences, activity and followers) 90 days after they closed, and recovered attention signals 90 days after their last change. The minutely `events.attention` job prunes up to 1,000 rows per directly pruned table per run through `db.sweeper()`, with RESTRICTIVE age policies (migration 0363). Pending requests, open items and notification preferences stay. Reported member actions, their subjects and evidence have no age limit (migration 0366). Member erasure clears matching member references on reported action subjects and evidence. The application can update only the sink scheduling flag on evidence. It leaves the text of Needs attention notes (`attention_activity.comment`) in place, except on an item linked to the workflow history it deletes: a note does not record whom it is about (migration 0387). When the redactor deletes a retained agent member send or redacts an outbound event, it also deletes the workflow history linked to that send or event, including the event's Common Room compatibility delivery; member erasure also deletes the workflow history of the member's hand sends to Claude routines (migration 0375). Agent member sends expire after 7 days through the restricted sweeper, except that one a workflow dispatch still names stays until that dispatch expires, so erasure can still reach its history (migration 0373). These retention exceptions do not allow deleting observations or audit history.
3. **Tenant safety.** Tenant tables are touched only through `db.tenant(workspaceId, tx => …)`. Never import the system pool outside the allowlisted modules. The `auth_*` tables are the documented exception to RLS — the nine sign-in ones (including two-factor and passkeys) decide the tenant rather than living in one, the two SSO configuration tables route a domain before sign-in, and the eight the OAuth provider added decide it one layer up, since a token's `aud` is what names a workspace. Four IdP trust, replay, durable grant and client registration tables resolve enterprise assertions before a tenant transaction (ADR 0056). The ten SCIM catalog and identity tables also resolve a bearer connection before the workspace is known. Their boundary is `ocmgr_auth`'s grants instead (migrations 0021 and 0026; ADR 0012, ADR 0009). `schema.AUTH_TABLES` is the list all three readers share.
4. **Schemas once.** Define shapes in Zod; REST, OpenAPI, MCP and CLI derive from them.
5. **Migrations are generated** by drizzle-kit and are expand/contract. Never hand-type a version prefix. The contract ships in a later release than the code that stops reading what it drops or renames, and says which release on a `-- ocmgr:contract-after <release> <why>` line (`docs/tenant-table-checklist.md`; the lock lint enforces the line from 0147).
6. **Keep the operational surface small.** One queue (pg-boss), one worker type, Postgres only in the core. Redis and RabbitMQ exist only inside the optional `events` compose profile for Outpost.
7. **Secrets** go through `packages/vault`. Never log them; pino redaction is configured, keep it that way.

What a *served* request (REST, hosted MCP, a queued job) may reach is narrower
than what a terminal may (review 2026-09-22, CF-vvkxuauu; `https://ocmgr.com/docs/self-hosting/operations`
has the table). Remote CSV and Slack-export paths must resolve inside
`OCMGR_IMPORT_DIR/<workspaceId>` (base `$OCMGR_DATA_DIR/imports`), checked again before a queued
backfill opens anything. Connector secrets come from the vault only; the
process-environment fallbacks (`GITHUB_TOKEN`, `DISCOURSE_API_KEY`, …) apply to
served paths only with `OCMGR_ENV_CREDENTIALS=1` on a single-workspace instance (startup and
workspace creation enforce it),
and `ToolContext.credentialEnv` defaults to none. Outbound HTTP to a
connector base URL, an enrichment MCP endpoint or a piece's `fetch` goes
through `@ocmgr/egress`, which pins DNS and refuses private destinations when
`OCMGR_EGRESS_PRIVATE=deny` (the default). Piece installs run `npm ci
--ignore-scripts` against the reviewed lockfile committed beside each catalogue
mapping (`scripts/pieces-lock.mjs` generates candidates for review);
`OCMGR_PIECES_UNLOCKED=1` is the logged escape hatch. A migration whose first line is `-- ocmgr:no-transaction`
runs outside the runner's transaction so it can build indexes `CONCURRENTLY`
and backfill in committed batches.
`-- ocmgr:pgboss-job-index` is only for indexes our queries need on pg-boss's job tables: an online migration builds them `CONCURRENTLY` per eligible leaf, and worker startup reapplies them after pg-boss upgrades or new partitions.
A merged migration's SQL is never edited; a
guard one turns out to need goes in `MIGRATION_PRECONDITIONS`
(`packages/db/src/migrate.ts`), keyed by its journal `when`, and runs
idempotently inside that migration's transaction before its first statement.

## Working here

Keep the public [contributor guides](docs/README.md) and tests in this repository.
Product guides, including self-hosting, live at https://ocmgr.com/docs.
For new tables or credentials, document retention, erasure, and credential
names in the pull request. Never include credential values. Maintainers update
the private inventories and validate them against the merged source tree.

CI runs on a workstation, never on GitHub Actions (ADR 0055): there is no
workflow file, and `test/ci-gates.test.ts` keeps it that way. Two commands:

- **A pull request merges on `pnpm ci:local`** (the `targeted` target) run on
  its head commit, which posts a `local / targeted` status: lint, shellcheck,
  build, typecheck and audit, then only the test projects
  `scripts/ci-changed.mjs` selects — the packages the change touches, every
  package that depends on them (through a manifest or a relative import of a
  test helper), the packages whose tests name a root file it changed, and the
  `@ocmgr/repo` checks, always. A change to the toolchain (the lockfile,
  `tsconfig`, the vitest config, `patches/`, the CI scripts) selects
  every ordinary project. When a path matches `LIVE_TRIGGERS` in
  `scripts/ci-live.mjs`, `targeted` also runs both live suites under the same
  status. `node scripts/ci-changed.mjs` prints the selection and the first
  matching path without running it.
- **Releases** run full CI on the public commit before publication. The
  maintainer's scheduled driver and hosted deployment runbooks live in the
  internal repository. The train requires `RELEASE_TARGETS` from
  `scripts/ci-local.mjs`. Run `pnpm ci:local all live` to reproduce that gate.

`pnpm ci:local live` runs host reporting and attention serially, outside
`all`. Follow the [live setup](plugins/README.md#run-the-live-outbox-regression-suite)
on each machine. `scripts/live-host-prereqs.sh` writes `~/.ocmgr/live-hosts/env`.
Verify it with `scripts/live-host-prereqs.sh --check`. Missing prerequisites fail
the selected status before the lock. Live tests always run afresh; a failure reruns both suites once and the status says when that passed.

The next train runs the tests that targeted selection left out. If it fails,
check what merged since the last green train. `ci:local` holds a machine-wide lock: one run at a time. Runs that
`--wait` take a ticket in `<lock>.queue/` and go first in, first out; a train
queues ahead of all ordinary runs on whichever machine runs its CI and waits
up to `--max-wait` minutes (180) for the run in progress rather than skipping its turn. **From an agent session, start runs
with `pnpm ci:local --detach --wait <targets>`**: the run gets its own session
and a log under `~/.ocmgr/ci-runs/`, so a session restart cannot kill it, and
it queues behind a held lock. Never run `ci:local` as an agent session's
background task or wait on it in a loop: detach it, and check back when it
should have finished. A lock whose driver and step are both gone is
taken over automatically; never remove one by hand while its recorded pid or
step group lives. `--on <ssh host>` runs the same command on a second
workstation (`scripts/ci-remote.mjs`): it pushes the commit into a bare
repository there, runs in a worktree per commit under that machine's own lock,
and posts the same statuses naming the machine; the host needs git, Node, pnpm,
Docker, pg_dump 17+, age 1.3+ (post-quantum recipients; Ubuntu's package is
older, so use the upstream release), jq, zip, GNU time (`/usr/bin/time`) and a `gh` that
may post statuses, never read access to GitHub. Each remote also needs OpenSSL,
Chromium's system libraries and its own live hosts. Run the setup script there
with curl, tar, git and shasum or sha256sum; it needs no root access.
`--on auto` prefers this Mac
for both detached and foreground PR runs: it uses `$OCMGR_CI_REMOTE` only
when this Mac is busy and the remote is idle. When both machines are busy, PR runs stay here.
Each machine runs one job at a time, so this machine and the remote can each
run one at once. Commit first: `ci:local` refuses a dirty tree, and `--on`
sends only the commit. A remote run's log is in `~/.ocmgr/ci-runs/` on that
machine (`ssh <host> 'tail -f ~/.ocmgr/ci-runs/<log>'`). When
`$OCMGR_CI_REMOTE` is not in your shell's environment, `--on auto` fails;
name the host explicitly with `--on <host>`.
A shard or targeted run that was interrupted or failed
resumes on the same commit with only the files that have not passed, and
reruns failing files once (ADR 0055's 2026-12-01 amendment). Database shards retain the existing
Postgres 17 refcounting within each run; all shards use two Vitest workers.
The image, self-host and restore evidence runs that lived on GitHub Actions
are `pnpm ci:local evidence` (`scripts/evidence/`), which the train runs every
28 days and which gates nothing; the Render check was dropped (ADR 0055). This
checkout's delivery logs use `redactDeliveryFields` and `Output` (not a universal
pino logger); `test/redaction-inventory.test.ts` records that boundary.

Plan, buffer and timing bounds run only with
`DATABASE_PERFORMANCE_BENCHMARK=1`, under `pnpm ci:local performance`
(`scripts/ci-performance.json`, serially), which is not part of `all` and
gates nothing; run it monthly. Ordinary PR CI and default local tests check
semantics but do not enforce those bounds. For a performance-sensitive change,
run `pnpm ci:local performance` on the branch before merging.

The seeded random tests (`concurrency-*`, `held-random-orders` and the
`numbers*` tests, which compare every number Datum shows with one worked out
separately from the bare rows) run a few fixed seeds on each change.
`pnpm ci:local search` gives them new seeds every day and more time
(`scripts/ci-search.json`). It gates nothing. A failure prints its seed; run
that test again with `CONCURRENCY_SEEDS=<seed>` or `NUMBERS_SEEDS=<seed>`. When
a definition behind a number changes, change `packages/mcp/test/numbers` too.

`node scripts/planted-mistakes.mjs --files <engine file>` asks whether the tests
would notice a mistake in a read: it plants small ones in that file's SQL, one at
a time, and lists those no test fails on. Run it on a read you add or rewrite. It
changes no file and gates nothing; some of what it lists makes no visible
difference, so read each one.

Open Postgres connections only with `databasePool` or `databaseClient`
(`packages/db/src/connection.ts`). They ask for dates in the one form the driver
can read. On a server set to another form, a plain `pg` connection reads every
date as null (`test/database-connections.test.ts`).

- `pnpm install`, `pnpm test`, `pnpm typecheck`, `pnpm lint` (Biome).
- Engine, database and repository `unit` projects run without Docker or a CLI build: `OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '* (unit)'`. Database-backed projects retain their own global setup. Follow [the tenant-table checklist](docs/tenant-table-checklist.md) when adding a table.
- Run the matcher harness (`pnpm test:matcher`) after touching the matcher — `packages/core/src/{score,blocking,cluster,compare}.ts` and `packages/core/src/normalise/`, whose tests live in `packages/core/test/matcher/`; it gates precision and recall on the synthetic fixture, and ratchets the wrong-merge counts against `fixtures/baseline.json` — `impureClusters` and `humansWronglyMerged` may not rise at any noise level. Raising one is allowed and is an edit to that file **in the same commit**, with the reason in the message. Regenerate it with `pnpm test:matcher:baseline`.
- For docs, write steps that can be executed and verified; docs are run in CI.
- `pnpm test` starts **one** `postgres:17` container for the whole run, shared by the ten database-backed projects (`db`, `engine`, `events`, `cli`, `mcp`, `api`, `auth`, `jobs`, `connectors/csv`, `vault`) and refcounted between their global setups in `packages/db/test/postgres.ts`; each fixture gets a private database. Ordinary fixtures clone a sealed database migrated once per disposable cluster. Explicit migration chains, custom locales, watch runs and caller-supplied databases run migrations directly. Its data directory is a 4 GiB tmpfs (allocated on demand), so throwaway databases create no anonymous Docker volume. Cleanup and the orphan sweep remove anonymous volumes with their containers, and the sweep only accepts the harness’s test naming pattern, including names read from stale state files. Running one package on its own still starts a container of its own. `DATABASE_URL` is reused instead when it is set. The container's name carries the pid that owes its stop; a run killed outright (a harness timeout, a stall watchdog) cannot stop it, so the next run to start one sweeps every `*-test-<pid>-*` container whose pid is gone, and SIGINT/SIGTERM/SIGHUP remove a run's own container before the signal proceeds. Without Docker those suites skip, so the root `test` script sets `OCMGR_REQUIRE_DOCKER=default` and the run fails instead, telling you to start Docker (`open -a Docker`); `OCMGR_ALLOW_NO_DOCKER=1 pnpm test` is the opt-out for a laptop without Docker. CI sets `OCMGR_REQUIRE_DOCKER=1` explicitly, which the script leaves alone and the opt-out cannot override. The opt-out and closes with `db suites: N ran, M skipped` and a loud partial-run line. A single-package run (`pnpm --filter @ocmgr/db test`) sets neither variable, still skips, and prints that same partial-run line.
- The projects that drive the compiled CLI share `test/binary-setup.ts`. Vitest runs their global setups before starting test files. The first selected binary-driving project checks the build and marks it ready on the root Vitest context; the others use the same binary. Local CI records the same source fingerprint after its workspace build, so the shards can reuse it. Package-only runs use the same setup, and unit-only runs skip the build. Keep compilation out of test files: another build can truncate a module while a running CLI subprocess imports it (CF-uvtndxpf). The MCP smoke test drives the real `ocmgr mcp` over a stdio pipe; the `api` suite drives Hono's `fetch` directly, so only `serve.test.ts` binds a port.
- `test/` at the repository root is a vitest project of its own (`@ocmgr/repo`) holding the checks that make sure the other checks run: that every `vitest.config.ts` is matched by a glob in the root `projects` list, that a package with a `test/` folder has one, that the Dockerfile copies a manifest for every workspace package, that `deploy/.env.example` documents every variable `doctor` validates and every credential a connector's setup descriptor names, and — `test/docs-claims.test.ts` — that the README, connector guide and this file describe the available connectors, MCP tools and exit codes accurately.

## Releases and the changelog

Datum uses semantic versions, 0.x until the API settles, with a `v<version>`
tag, a GitHub Release and a `CHANGELOG.md` section (Keep a Changelog) for each.
Not every train is a release. `scripts/release-version.mjs` is the long version.

- **Label every pull request** so the changelog can place it: `enhancement`
  (Added), `bug` (Fixed), `security`, `deprecation`, `removal`, or
  `no-changelog` for CI, tests and other changes nobody running Datum would
  notice. Unlabelled is Changed. The title is the changelog line, so write it
  for someone running Datum.
- **Label a breaking change `breaking`**, and give its description a
  `## Breaking changes` section that says what to do on upgrade.
  `release:prepare` refuses a breaking pull request without one. Breaking
  means somebody must act: a `/v1`, `/community/v1` or `/api/v2` route, an MCP
  tool or its input or output, or a CLI command, flag or `--json` shape that is
  removed, renamed or changes meaning; an `OCMGR_*` variable removed or
  renamed; or a migration that needs an operator step (a contract migration
  whose code is not yet released).
- **To release**, run `pnpm release:prepare` (or `--version X.Y.Z`; the first
  release needs one) on an up-to-date main, review the section, and merge it
  in a pull request titled "Release v<version>" with `no-changelog`. The next
  release train tests the commit that last updated its notes rather than main,
  then runs `pnpm release:publish`: the tag, the GitHub Release and, when
  `OCMGR_RELEASE_IMAGE` names a repository, a multi-architecture image tagged
  `<version>`, `<major>.<minor>` and `latest`. It then deploys that commit,
  stamped with the version (`ocmgr --version`, the image's
  `org.opencontainers.image.version`, the Fly image label). Merges after it
  ride the next train. To supersede a failed **untagged** candidate, merge the
  fix on main with an update to that version's notes in `CHANGELOG.md`. The next
  scheduled train tests that commit. A previously accepted green candidate
  still releases its exact SHA even if newer notes have merged.
- **Publication gates deployment.** The GitHub Release stays draft until the
  optional image push succeeds; a tag alone does not mean publication finished.
  Both local and remote trains save the exact candidate, image repository and
  publication completion beside the train worktree before publishing. A failed
  tag push, GitHub Release, image push or deployment is resumed by the next train
  or `--retry`, even after main advances. Completed publication is not repeated
  just because deployment failed. `pnpm release:publish` also finishes partial
  publication by hand; the train passes `--commit <tested-sha>` to pin its input.
  Once tagged, a version cannot be superseded: finish it, then prepare a new one.

## Running it as it ships (Docker Compose)

The self-host stack is `postgres:17` plus one image that is the CLI, the API and
every connector. `ocmgr` is the image's entrypoint, so every command in this
file works as
`docker compose -f deploy/docker-compose.yml exec -T app ocmgr <command>`.

```sh
docker build -t ocmgr:local .
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/deploy:/env" \
  --entrypoint ocmgr ocmgr:local \
  doctor --init --out /env/.env --json        # writes deploy/.env; safe to re-run
docker compose -f deploy/docker-compose.yml up -d
curl -s localhost:3000/healthz
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
```

- **The app container migrates before it serves**, under `pg_advisory_lock`, so
  an upgrade is `pull && up -d` with no migration step to remember, and two
  replicas starting together is safe.
- **One `.env`**, at `deploy/.env` (the compose file's own directory is the
  project directory, so that is the file both `${…}` substitution and the
  container read). `deploy/.env.example` documents every variable the code
  reads. It is gitignored and excluded from the build context; never commit one
  and never echo its contents.
- **The stack will not start without a Postgres password you chose.**
  `POSTGRES_PASSWORD` has no default in the compose file, deliberately: a
  default is a published password on every install that never wrote a `.env`.
  `doctor --init` generates one; `doctor`'s `db_password` check then fails on
  any value that ships in this repository, including `.env.example`'s
  `change-me`. The `--user` flag above is not optional on Linux — the image
  runs as uid 1000 and `deploy/` belongs to whoever cloned the repo.
- **Profiles**: `tls` is Caddy. `events` is written as comments in the compose
  file rather than as YAML, because `packages/events` and Outpost are Phase 2b —
  do not add a queue, a Redis or a RabbitMQ to the base stack (ground rule 6).
- **The worker runs in the app container.** `serve --embedded-worker` is the
  command the compose file gives it, so the base stack is still one container
  and pg-boss's tables live in the same Postgres (ADR 0003). `ocmgr worker`
  is the scale-out shape — the same image, no HTTP — and if you run one, run
  `serve` *without* the flag: exactly one process should be reconciling the
  queue configuration on each boot. REST/MCP merges use a lazy enqueue-only
  handle to relabel posted cards. Signed GitHub and Slack webhooks use the
  ingest enqueue-only path after committing new rows, closing each delivery's
  handle afterward; a live worker enables matching and avatar jobs. Since the
  matching queues **burst** (ADR 0003), the flag also means the two slots
  draining a backlog are busy for its length and share the api's
  ten-connection default pool (`OCMGR_DB_POOL_SIZE`) with every HTTP request; there is no throttle between
  the two shapes, and `https://ocmgr.com/docs/self-hosting/operations`'s "Two services, not one" is the
  operator's version of the trade.
- **What the queue actually carries.** The main ingestion and routing queues below
  apply according to what an install has switched on:

  | queue | sent by | what it does |
  |---|---|---|
  | `github.redelivery_sweep` / `github.redelivery_scan` | GitHub intake 5xx marker plus hourly safety pass, core partition | page connection IDs, start one scan per App per cycle and dispatch by installation; null/429/5xx only, at most five delivery pages and 50 requests per App per pass, 25 intents per connection, one-hour lookback; up to six one-minute continuations retain the original window; legacy `github.redeliver` stays exclusive and forwards queued jobs for one release |
  | `ingest.backfill_page`, `piece.backfill` | `ocmgr ingest --enqueue`, REST/MCP, scheduled polls | Each queue has four slots across workers and runs at most one page per connection. A short per-queue lock covers selection and the pg-boss claim. Workers count active pages across processes and give each workspace ceil(4 / competing workspaces), minimum one. `OCMGR_BACKFILL_MAX_SHARE=0` is automatic. Values 1..4 can lower that share. Spare slots are borrowed, so a lone workspace keeps all four. Each worker favours the workspace, then connection, that has used the least time on its own slots. |
  | `ingest.inbound` | durable webhook/push intake and `inbound.sweep` recovery | eight local slots; select the least recently served runnable workspace below ceil(8 / workspaces), minimum one, before native fetch. `OCMGR_INBOUND_MAX_SHARE=0` selects the automatic share, 1..8 lowers it; spare slots are borrowed when no runnable contender needs them, so a lone workspace keeps all eight. Subject groups remain serialized; indexed distinct-subject heads skip busy backlogs. No fairness requeues or priority changes; in-flight work finishes |
  | `route.evaluate` | `ocmgr ingest` | which rules match one activity row |
  | `route.deliver` | `route.evaluate` | one Slack or Teams card, paced and leased |
  | `route.relabel` | every merge path, `match.identity` included | edit the cards already posted about a member |
  | `route.reply_sweep` | cron, every five minutes | page unanswered, unhandled community thread roots past each rule’s reply delay into exactly-once activity deliveries |
  | `route.segment_sweep` | cron, every minute | turn segment entries and departures on the event log into deliveries for segment rules (ADR 0036), and enqueue the cards a reconnect released |
  | `match.identity` | `ocmgr ingest` | match one newly created account, or an existing one a delivery gave a new address, name, handle, link or avatar hash, and its blocking neighbourhood; while its workspace's keys are behind, park (re-send once, far in the future) for `keys.rebuild` to release |
  | `keys.rebuild` | worker start, `match.identity` | rewrite one workspace's blocking keys not at the current key version, a page per transaction; one per workspace at a time, with a heartbeat; releases the workspace's parked matches when done |
  | `profile.derived` | committed ingest pages and deliveries, hourly recovery | refresh organisations, coworker segments and enrichment for up to 200 durably dirty members; coalesced per workspace, core partition |
  | `profile.recompute` | `match.identity` | rebuild the golden record for the members a merge changed |
  | `avatars.hash` | `ocmgr ingest`, once per run | perceptual hashes and private 96px WebP thumbnails for real account photos, reusing the same download |
  | `images.organisation_logos` | hourly at minute 37, core partition | discover and store private logos for two or more community members (staff excluded), or a GitHub org with a community member; own-site raster icons only, no SVG; at most 200 attempts/five minutes per workspace, thirty seconds per organisation; thirty-day refresh including failed attempts; `ocmgr organisations refresh-logos` runs it synchronously |
  | `images.link_icons` | hourly at minute 47 while `OCMGR_LINKS=on`, and link creation | the target site's own favicon for each host a tracked link points at, once per host per workspace, through the logo discovery and its caps (200 hosts/five minutes per workspace, thirty seconds per host, thirty-day refresh including failed attempts); served at `GET /v1/tracked-links/{id}/icon`, so no favicon service learns a link's target; `ocmgr links refresh-icons` runs it synchronously |
  | `judgment.shadow` | `match.identity`, when a provider is on | ask the instance judgment provider about one match's grey pairs, after that match has committed (ADR 0035) |
  | `events.publish_drain` / `events.publish_batch` / `events.publish` / `events.sweep` | workspace discovery, two drain lanes per workspace (ready first lanes outrank second lanes, including wakeups), retry children; cron/re-arm throttled to one sweep per five-second slot | Drains claim up to 32 rows at a time and yield after about ten seconds; free drain slots poll every two seconds, including with NOTIFY; explicit-ID jobs retain cap/slice continuations. Outpost from the first database registration of a successful delivery probe (shared `ops.events_delivery_state`; `events_delivery_since`, compared with when a row was recorded; a later workspace or one already publishing starts at its creation); pending rows recorded earlier become `unpublished`, explicit admin `events publish --since` replays them (ADR 0017) |
  | `events.retention` | hourly at minute 23, core partition | prune the terminal outbound ledger after 90 days and reader clearance, at most twenty batches of 1,000 through the restricted sweeper; lagging sinks hold ordinary events until 180 days, erasure topics until every sink passes; unresolved holds and pending deliveries always retain their event |
  | `events.publications_backfill` | worker start and events sweep | Release A copy retained in B: singleton core job, 1,000-row `(created_at, id)` pages; durable ops cursor and completion, at most one third copying, ten-second slices; B verifies completion before switching publishers to narrow state |
  | `events.held` | durable destination hold windows, discovered by `events.sweep` | record the window in commit order from a saved resume point, record cancellations and deliver chosen held events to one destination, 64 candidates per page, up to 16 concurrent sends per process, ten-second job slices; per-window singleton and persistent receipts resume after a crash; 72-hour eligibility, current erasure-safe payloads |
  | `events.outbox` | cron, every minute, singleton | prune Outbox receipts after 14 days, then, with `OUTPOST_URL`, read one 500-attempt page per workspace and agent principal tenant, least recently checked first, at most 100 pages or 45 seconds a run; each tenant's window, cursor, receipts and webhook reservations commit atomically, so retries never skip attempts within Outpost's 14-day retention window |
  | `events.attention` | cron, every minute, singleton | prune expired workflow and attention rows (ground rule 2), then per workspace project source health into Needs attention and, unless `OCMGR_WORKFLOWS=off`, expire pending gateway requests and project delivery and workflow signals; with `OCMGR_ATTENTION_ALERTS=on`, schedule summaries and process up to ten due notifications per workspace. A workspace that fails is logged and skipped, and the run is then marked failed |
  | `events.mcp_publish` / `events.mcp_sweep` / `events.mcp_reconcile` | native publish receipts, events sweep | independent MCP fan-out per event/principal tenant and subscription reconciliation; native delivery never waits for MCP cleanup (ADR 0041) |
  | `routine.sweep` | cron, every minute, core partition | read outbound events for local routine destinations, deliver the workflows that outcome groups start, recover due deliveries and prune completed history after 30 days |
  | `routine.deliver` | `routine.sweep` | one direct Claude routine POST through pinned egress; persisted backoff, terminal 4xx and session link. Not the only routine path: `send_member_to_agent` and `send_organisation_to_agent` POST synchronously from the request (ADR 0041's 2026-10-26 and 2026-10-27 amendments) |
  | `sync.sweep` | cron, every minute | read the event log and make the delivery rows it implies (ADR 0031); then turn `sink_due` marks on Outcomes tests, workflow runs and outreach evidence into deliveries in separate transactions for tests and workflow events |
  | `sync.deliver` | `sync.sweep`, `sync.backfill_page`, `sync.retry` | up to 20 ready delivery jobs per fetch, one head per subject; compatible warehouse upserts share a statement; untouched pending member/organisation state can coalesce with retained skipped rows; previously attempted warehouse rows, CRM/S3 and cleanup actions remain individual, at most four per process with waiting before claim |
  | `sync.backfill_page` | `ocmgr sink backfill`, REST/MCP | one keyset page of a sink's filtered walk, 500 members |
  | `sync.retry` | `sync.sweep`, or a person | recover pending sink deliveries, respecting persisted backoff |
  | `statistics.refresh` | cron, every minute, core partition | refresh planner statistics (ANALYZE, paced like autovacuum) for each workspace table with 2,000 or more rows changed since the last refresh, so a large import into a shared database does not leave reads of it slow |
  | `usage.rollup` | 00:40 and 12:40 UTC | recompute three UTC days of movement (ADR 0034), backfill counted separately, and reconcile outgoing totals across the seven-day destination scan |
  | `data_check.sweep` / `data_check.run` | daily at 04:37 UTC, core partition, one job per workspace | read-only check that what is stored still adds up (`packages/engine/src/data-check.ts`: accounts on live members, records that match their accounts, lists that match their filters). Broken rows are looked at again two hours later, so work in progress is not reported; only what both passes found is saved, as counts in the workspace's one `data_checks` row, logged, and shown as `dataCheck` in `ocmgr jobs status`. A broken rule is a fault in Datum: it repairs nothing. `ocmgr db check` runs it now, with the ids. Skipped while a hosted subscription is paused |
  | `organisation_set.sweep` / `organisation_set.refresh` | hourly at minute 11, or inline relevant changes | materialise saved organisation-only filters with team excluded; emit set entries and departures |
  | `links.compact` | hourly at minute 41, core partition | ADR 0046 retention: through `db.sweeper()`, fold each closed UTC day of anonymous tracked-link clicks older than 13 months into one `link_click_days` row per link and delete those clicks, at most twenty batches of 200 links per invocation; personal clicks are never touched. Oldest day first, and a day that fails is logged and skipped for the run, which is then marked failed, so it cannot stop the days after it. Scheduled whatever `OCMGR_LINKS` says, because retention is owed to rows already stored |
  | `attribution.sweep` | cron, every five minutes, only while `OCMGR_LINKS=on` | find the workspaces holding a tracked link, then per workspace resolve conversions ingested in the last week that have no stored answer and refresh up to 500 older-model answers per page regardless of age, 20 pages a job (ADR 0046, hand-off 30); merges and splits re-resolve inside their own recompute, and an ordinary delivery or backfill page does not |
  | `crm_clears.sweep` / `crm_clears.rebuild` | cron, every minute, core partition | after a connection's `crmClears` is turned off, rebuild the listed accounts' members a page per transaction, whatever the connection's status (ADR 0045) |
  | `analytics.refresh` | hourly cron | refresh private analytics rollups (ADR 0032) and diff-refresh positive tenant member activity ranks; default most-active order may lag by one refresh interval, while displayed counts stay live. Erasure removes affected rank rows immediately; profiles rebuild refreshes inline. Then send labels that an older worker left on another member to the member that has their account (`sendLabelsHome`), then retry unfinished gateway credential rotations and alert once on any overdue (ADR 0021), then dissolve up to 500 legacy memberless, unprotected organisations per workspace, with `organisation.dissolved` (CF-khwotlez). Each workspace sweeps in its own transaction; one that fails does not stop the rest, and the run is then marked failed |
  | `system.backup` / `system.canary` | cron | ADR 0014, and the heartbeat everything else's health is read from |

  Everything on that list still has a synchronous command that does the whole
  job at a terminal — `ocmgr match`, `profiles rebuild`, `avatars hash` —
  and the queue changes *when* the work happens, not what it produces. What it
  buys is the one thing a terminal cannot: a merge the *matcher* makes now
  relabels the cards already in a channel, which `match --all` could never do
  because it can change tens of thousands of members in one transaction.
  `match.full`, `export.run` and the two crons on CF-xbifbkiv stay off the queue
  until `rematch_runs`, an `exports` row and a definition of "silent" for an
  export connection exist.
- **OAuth-attempt retention** (ADR 0026) runs as `oauth.sweep`, hourly at minute 23,
  on core/all workers (including `serve --embedded-worker`), never pieces-only or
  enqueue-only processes. It prunes attempts expired more than 30 days ago, at
  most twenty batches of 1,000 per invocation through `db.sweeper()`. The same
  job prunes tool idempotency receipts (ADR 0041) and act journal rows (ADR 0047)
  older than 30 days, each with its own independent cap of twenty batches of
  1,000: at most 140 batches across the seven tables, including expired ephemeral references, IdP assertion receipts, held destination receipts and feedback older than one year. A short batch ends only
  that table's loop; the OAuth log's counts still cover attempts alone. Failed
  batches roll back; remaining work waits for the next hour. This is internal
  maintenance, not a new user-facing DELETE capability. Inspect completed runs
  with `ocmgr jobs ls --queue oauth.sweep --state completed --json`.
- **Sinks** (ADR 0031) add the four `sync.*` queues above: a sink is a
  subscription over `outbound_events` topics that writes the graph into a
  customer's CRM or warehouse through the pieces host's action kind, keyed on a
  custom property holding **our** id and never on an email address, a domain or
  a name. Mappings are data in
  `packages/connectors/catalogue/sinks/*.yaml`; `member.redacted` fires a mapped
  `redact` action and `member.merged` a `merge`, because erasure is owed
  downstream. The queues are `sync.*` rather than `piece.*` so they are
  readable apart in `ocmgr jobs ls`, and they run on the **pieces** partition —
  `isPiecesPartition` in `packages/cli/src/worker.ts` is the one place that is
  decided.

  **A sink writes members, organisations or activities**, and the mapping decides which
  (ADR 0031's 2026-09-17 amendment, CF-yaexuiil). Six mappings write one
  Contact, Lead or row per person; six write one HubSpot Company, Salesforce
  Account or warehouse row per *derived* organisation, keyed on the organisation
  id. The subject is on the `sinks` row and on every read surface, and it
  decides three things: the topics (the five `member.*` ones, or
  `organisation.created`, `organisation.updated` and `organisation.dissolved`),
  the filter vocabulary (ADR 0025's, or the organisation-only `organisation.*` fields
  compiled by a sibling that shares no field list with it — and a segment is
  refused, because a company is not in one), and the actions. An organisation
  has no `redact` and no `merge`: erasure reaches a company record through the
  people it was derived from. What it has instead is `dissolve`, which clears
  the key property and zeroes the community headcount when the organisation
  stops being derived. **One connection kind per package, not per mapping** —
  `hubspot-companies` shares `piece:hubspot` with the Contact mapping, and one
  package carries one pin.

  Warehouse activity mappings cover Snowflake, Postgres, S3 and BigQuery, with
  activity_id keys, privacy-gated titles and durable erasure tombstones (PR 3).
  BigQuery uses the reviewed host adapter and vaulted serviceAccountJson.

  **`sync.sweep` is the reader, and it is not optional.** A sink is a *second*
  reader of the log Phase 3 writes, so something has to read it: without the
  cron, an enabled and verified sink records every change and delivers none of
  it, which is the shape `events.sweep`'s own header records having been built
  once already. Its period is the feature's latency. A `member.redacted` is
  swept against every sink that has ever *sent* that member — enabled or not,
  archived or not — because a workspace that switched a sink off still has a copy
  of that person in somebody else's database, and erasure is owed to them rather
  than to the customer who switched it off (ADR 0016). An
  `organisation.dissolved` is swept the same way, for the neighbouring reason: a
  Company record that goes on claiming a community that is not there is a wrong
  answer an account team acts on, whoever switched the sink off.
- **Presence collection** (ADR 0030) adds `presence.sweep` and `presence.poll` for hourly Discourse last-seen snapshots, with a separate page checkpoint. `ocmgr presence sync <connectionId>` processes one page synchronously; repeat until complete. PostHog uses its existing `piece.poll` job. Slack's member analytics CSV is a file import, not a poll (`ocmgr presence import-slack-analytics`, hand-off 27): it records only days the export states and creates nobody. Presence never enters `route.evaluate`; [https://ocmgr.com/docs/activity/presence-imports](https://ocmgr.com/docs/activity/presence-imports) covers configuration, coverage and erasure cutoffs.
- **`ocmgr ingest` holds an enqueue-only handle** (`createIngestRouter`),
  which is what turns newly ingested rows into `route.evaluate`, `match.identity`
  and one `avatars.hash` without the ingesting process becoming a second queue
  supervisor. It asks two questions once, before opening any pg-boss connection:
  has this workspace a live routing rule, and **is a worker alive** — the canary
  read out of the job table by `workerIsLive`. With neither, it is completely
  inert. The second question is the whole of "a queue with no worker is worse
  than no queue": an instance upgrading from a compose file that predates
  `--embedded-worker` must not have its ingest silently stop matching, so it
  enqueues nothing and `ocmgr match` does what it always did. A queue it
  cannot reach warns rather than failing the ingest. One ordering compromise is
  written down where it lives: `avatars.hash` is sent at the *end* of a run, so
  an account matched by the queue is matched without `avatar_band` — which costs
  recall on one blocking key and nothing else, and the next `match` recovers it.
- **`sharp`** resolves to the prebuilt `@img/sharp-linux-*` package inside the
  image; the runtime stage installs no toolchain. `scripts/evidence/image.sh`
  proves it decodes an avatar on both architectures (`avatars hash --dry-run`
  in the built image), as part of `pnpm ci:local evidence`.

## `ocmgr doctor`

The one command to run first on a fresh install and first when something is
wrong. It checks the environment against a Zod schema (`packages/cli/src/doctor/env.ts`
— the only complete list of what the code reads; add to it in the same change
that adds a variable), Postgres reachable and ≥16 with `pg_trgm`/`unaccent`/
`pgcrypto`, migrations at head, `SET ROLE ocmgr_app` working with no
BYPASSRLS, every *tenant* table forcing RLS with a `tenant_isolation` policy (the
same catalog lint as `packages/db/test/migrations.test.ts`), the public URL
answering its own `/healthz`, the GitHub and Slack tokens still accepted by the
vendor, and `/data` writable — plus `db_password`, which fails when the database
password is one that ships with OCMGR rather than one somebody chose.

One check is about who is *calling*. `trusted_proxy` (ADR 0024) reads
`OCMGR_TRUST_PROXY` — a hop count, or a list of the proxies' addresses —
and then makes one request to the public URL's `/healthz?whoami=1` from outside,
to see whether the setting matches the proxy that is actually there. It is the
only check whose answer cannot be read off any configuration this process can
see, and both of its wrong answers are silent: unset behind a proxy, every
caller in the world shares one unauthenticated rate-limit bucket; set with
nothing in front, a caller picks its own bucket by sending a header.

Six checks are about who can get in. Four are sign-in (ADR 0012):
`auth_secret`, `smtp` and `cookie_security` read the environment, and
`auth_role` checks that `ocmgr_auth` reaches every `auth_*` table and
nothing else — the grant that stands in for the row-level security those tables
cannot have. The first two are *skipped* when unset, because an instance
reachable by API key alone is a supported way to run this; `cookie_security`
fails, because its two wrong answers are both silent (https with a non-`Secure`
cookie sends the session in clear, and plain http with a `Secure` one makes
sign-in loop with nothing in any log). `signing_key` is the fifth and is about
the same secret from the other end: whether the authorization server's stored
key can still be *read* with it.

The sixth is `agent_auth` (ADR 0009): whether an MCP client can connect. It
checks the public URL is https or loopback, that RFC 8414 metadata answers at
the root of it, that the `issuer` inside matches the URL it came from, and that
the `jwks_uri` behind it has a key — all four from outside, over the public URL,
because that is where Claude.ai will be standing. Skipped with no
`OCMGR_AUTH_SECRET`, where an agent connects with an API key instead.

Every check's `docs_url` points at a heading in `https://ocmgr.com/docs/self-hosting/setup` ("What `doctor`
checks"), and a test walks the report asserting each anchor is a real heading —
a hint that costs the reader a 404 is worse than no hint.

Every check runs even after one fails — the report is the whole picture — and
`--json` is one object per check with `{ok, hint, docs_url}`, exiting non-zero if
any failed. A check that cannot apply is `skipped`, which is not a failure: a
Slack-export-only workspace has no tokens to probe and must still come out
green. `--init` writes the file `--out` names — `.env` in the working directory by
default, which is why every invocation in this file passes `--out /env/.env` to
land it in `deploy/` — and prints next steps as `{human_url?, what_to_say}`
(ADR 0019). It never rewrites a value already in the file, which is what makes
the droplet installer re-runnable, and it writes 0600 whether it created the
file or found one.

`OCMGR_MASTER_KEYS` is an ordered `id:base64` list; the first key wraps new
workspace DEKs in `packages/vault`. `doctor --init` generates a key and `doctor`
checks the canaries; a database backup needs these keys to recover credentials.

## Installing it somewhere (agent-first)

- `deploy/droplet/install.sh` — Ubuntu 24.04 to a serving instance: base
  packages, Docker, ufw (22 always; 80/443 only with `--domain`, since without
  it nothing listens on them), clone or pull into `/opt/ocmgr`,
  `doctor --init`, compose up, wait for `/healthz`, print next steps. Idempotent step by step, so
  re-running it is both the retry and the upgrade; `--json` carries the whole
  doctor report.
- `deploy/claude-plugin/` — the Claude Code plugin, skills `deploy-droplet`,
  `deploy-local`, `connect-sources`, `connect-sinks` (the other direction: a CRM
  or a warehouse, ADR 0031), `operate` and `map-source` (which drafts a
  catalogue mapping from a sample payload, and keeps a new piece kind gated on a
  mapping merged here rather than on a package somebody installed). Per ADR 0019 every step is a
  command followed by the command that proves it worked; a failed check stops
  the sequence. When you change a command's flags or output shape, change the
  skill in the same commit — these are the instructions a stranger's agent will
  follow with nothing else to go on.
- The acceptance criterion — on a clean machine, build, `doctor --init`, up,
  `/healthz`, `doctor --json`, a workspace, an API key, one contact through
  `/community/v1` and read back, in under 15 minutes — is
  `scripts/evidence/selfhost.sh`, part of `pnpm ci:local evidence`, which the
  release train runs every 28 days. A workstation's warm build cache makes its
  time an underestimate; follow the sequence by hand on a clean machine before
  a release that changes the image or the compose file.

## Running the CLI locally

The `ocmgr` binary lives in `packages/cli` and runs against any Postgres 17.

1. Build it and its workspace dependencies: `pnpm -r --filter '@ocmgr/cli...' build`, then run `node packages/cli/dist/bin.js <command>` (aliased below as `ocmgr`).
2. Environment: `DATABASE_URL` (the Postgres to use), `OCMGR_WORKSPACE` (or `--workspace <id>` on every tenant command), `GITHUB_TOKEN` for the GitHub connector and `SLACK_BOT_TOKEN` (plus `SLACK_SIGNING_SECRET`, only to receive webhooks) for the Slack API connector (stored vault credentials take precedence over each setup descriptor's environment fallback; GitHub and Slack app flows store their returned credentials automatically).
3. Phase 0 sequence:
   ```sh
   ocmgr doctor --json                                    # every check, {ok, hint, docs_url}
   ocmgr migrate
   ocmgr workspace create --name "My community"          # prints the id; export OCMGR_WORKSPACE=<id>
   ocmgr connection setup github                          # inputs, human steps ({human_url, what_to_say}), verification
   ocmgr connection create --kind github --config '{"org":"<org>"}'
   ocmgr connection create --kind slack-export --config '{"path":"/path/to/export.zip"}'
   ocmgr connection create --kind slack --config '{"history": false}'      # the Web API; needs SLACK_BOT_TOKEN
   ocmgr connection create --kind commonroom --config '{"sourceWorkspace":"ROOM_ID"}'  # inspect and import with ocmgr migration; https://ocmgr.com/docs/getting-started/migration
   ocmgr connection verify <connectionId>
   ocmgr connection update <connectionId> --config '{"teamId":"T0123"}' [--replace]   # merged into the stored config; what `verify`'s hints tell you to run
   ocmgr ingest <connectionId> [--pages N] [--cursor '<json>' | --cursor null]   # resumes from the stored cursor
   ocmgr avatars hash [--connection <id>] [--limit N]     # perceptual hashes; run before match, avatar_band is a blocking key
   ocmgr match [--all | --identity <id...>]
   ocmgr profiles rebuild
   ocmgr stats
   ocmgr review list [--status open] [--min-score 0.8] [--limit 25]  # the queue as data: cards, breakdown, evidence, masked emails
   ocmgr review decide <id> --merge|--not-same|--skip --reason "..."  # one decision, through the engine call the MCP tool uses (`--reason` optional on all three surfaces)
   ocmgr review export-html --out review-queue.html [--limit 500] [--force]   # static review queue (J/K, masked emails, 0600); --force replaces an existing file; --json prints the same data
   ocmgr members search [query] [--source github] [--company acme] [--seen-since 2026-01-01]
   ocmgr members show <memberId> [--fields emails urls profile]     # compact by default; `--fields` opts into personal data
   ocmgr members explain <memberId>                                 # every link, its evidence, method, actor, pinned, gate
   ocmgr tags list [--query champion]                               # the community's own labels; tags never influence matching
   ocmgr tags create <name> | tags add <memberId> <tag> | tags remove <memberId> <tag> | tags delete <tag>
   ocmgr segments list | segments create <name> [--filter-tag champion] | segments add <segment> <memberId...>
   ocmgr segments status <segment>                                  # who is in it now, since when, and how many moved this week
   ocmgr segments fields [--group contact]                          # the closed vocabulary a filter may name, with this workspace's custom fields
   ocmgr segments preview --filter '<json>'                         # what a filter would select, before saving it
   ocmgr segments update <segment> [--name] [--description] [--filter '<json>' | --clear-filter]
   ocmgr segments history <segment> [--since] [--limit]             # who entered and left, newest first
   ocmgr segments refresh <segment>                                 # walk the whole community now
   ocmgr custom-fields list | custom-fields set <memberId> <field> [value]
   ocmgr members add-fragment <memberId> --source manual --field title --value "..."
   ocmgr activity [--member <id>] [--source slack] [--since 2026-08-01]
   ocmgr export --format csv --out members.csv
   ocmgr apikey create --scopes read,write --name "zapier"          # the REST credential; the secret is printed once
   ocmgr db check                                                   # does what is stored still add up? Every rule, read only
   ocmgr usage                                                      # what moved in and out, this month and last
   ocmgr connection discover <connectionId>                          # the channels a rule can post to, with their ids
   ocmgr routing rule create "New issues → #support" --source github --connection <id> --channel C0123456
   ocmgr routing rule create "Champions → me" --source github --connection <id> --user U0123456   # or --user-email ada@example.com: a DM, not a channel
   ocmgr routing rule list [--source github] [--enabled|--disabled]  # with what each rule has delivered
   ocmgr routing rule update <rule> [--enable|--disable] [--filter '<json>']
   ocmgr routing rule show <rule> | routing rule delete <rule>            # delete is soft: the id and its deliveries stay
   ocmgr routing test <rule>                                        # one message, to see what routing looks like
   ocmgr routing test --user U0123456 --connection <id>             # the same card to one person, with no rule
   ocmgr routing deliveries [--status skipped] [--rule <id>] [--member <id>]   # what was posted, and what could not be
   ocmgr serve --port 3000 [--embedded-worker] [--trust-proxy 1]     # /v1, /community/v1, /openapi.json, /healthz
   ocmgr worker                                                     # the queue on its own (scale-out)
   ```
   Or all of it in one command, with wall-clock time per stage and a summary JSON in `docs/spike/` (gitignored except fixture summaries):
   ```sh
   ocmgr spike --name "My community" --slack-export /path/to/export.zip --github-org <org>   # real sources (needs GITHUB_TOKEN)
   ocmgr spike --name "My community" --slack-token-from-env --github-org <org>               # the Slack Web API instead (needs SLACK_BOT_TOKEN)
   ocmgr spike --name "Fixture 20k" --fixture 20000 --seed 7 --noise medium                  # the synthetic community through the same pipeline
   ```
   `--fixture` registers four `fixture-<source>` connectors (slack, discourse, github, csv) from `@ocmgr/fixtures`, so the database pipeline is exercised end to end; the summary also carries the in-memory harness precision/recall and a ground-truth check of the database graph.
4. Every command accepts `--json` (data on stdout, progress on stderr); mutating commands accept `--dry-run`, which does the real work in a transaction that is rolled back — the counts are real, nothing is written. `avatars hash` keeps the promise without the rollback: it waits on the network between writes, so there is no single transaction to roll back, and it skips the writes instead. `sink verify`, `sink test`, `sink backfill` (ADR 0031), `judgment eval` (ADR 0035) and `members send-agent` (ADR 0041) are the other five: the write each makes is a property, a record, a walk in **another company's database**, a batch of this community's accounts sent to a third party or a run on somebody's agent, which no transaction here can roll back, so under `--dry-run` they print what would be done and talk to nobody. `connection github-redeliver` reads GitHub delivery metadata under `--dry-run`, without claiming or requesting a delivery. `sink create`, `update` and `delete` roll back like everything else. Failures print `{"error": {"code", "message", "hint"}}` on stderr under `--json` and exit:

   | Code | Exit | Means |
   |---|---|---|
   | `FORBIDDEN` | 2 | The signed-in caller is not the note author or lacks write scope. |
   | `USAGE` / `CONFIG` | 2 | A bad flag, a bad `--config`, a missing `DATABASE_URL` or workspace, or a stale backfill checkpoint. Fix the call; restart stale checkpoints with `--cursor null`. |
   | `NOT_FOUND` | 3 | The named connection, workspace or member is not in this workspace. |
   | `DATABASE` | 4 | Postgres is unreachable, or the migrations have not been run, or (`match`) the workspace's stored keys are mid-rebuild: retry when `ocmgr jobs status` shows `.keys.behind` false. |
   | `CONNECTOR` | 5 | The source refused, timed out or returned something unreadable. Retry, or fix the connection's credentials. |
   | `CONFLICT` | 6 | The call contradicts something already decided: a name is taken (e.g. `workspace create --name X` when X's slug exists), the member was erased (ADR 0016's tombstone), or the pair carries a standing "not the same". Choose another value, or do what the hint names. Retrying will not help — a write naming an erased member never will. |
   | `INTERNAL` | 1 | A bug in OCMGR. Retrying will not help; please report it with the message. |

## Running the MCP server

`ocmgr mcp` serves the tools on stdin/stdout in `direct` mode: it binds
`@ocmgr/engine` in-process through `db.tenant`, so an agent gets exactly the
capabilities the CLI has, against one workspace, with RLS on.

```sh
DATABASE_URL=postgres://… OCMGR_WORKSPACE=<id> node packages/cli/dist/bin.js mcp
```

Configuration is the environment, as the MCP spec expects of a stdio server:
`DATABASE_URL`, `OCMGR_WORKSPACE`, and `OCMGR_MCP_WRITE=1` to allow the
write tools (deciding a review item, adding a fragment, and everything that
changes a tag, a segment or a custom field). Without that
variable the write tools are still listed — an agent should be able to tell
"not permitted here" from "does not exist" — and refuse with the switch named.
Over the hosted transport below, live scopes filter the listed schemas; initialization
instructions retain withheld names and the scopes that unlock them. Both transports are compact by default; stdio keeps its named-switch refusals. A
stdio server never enforces a hosted subscription, whatever `OCMGR_HOSTED` says:
it is a process somebody started at their own terminal against their own
`DATABASE_URL`, so `workspace_stats.hosting.hosted` is always false there.

Client configuration is the same JSON everywhere:

```json
{
  "mcpServers": {
    "datum": {
      "command": "node",
      "args": ["/absolute/path/to/packages/cli/dist/bin.js", "mcp"],
      "env": {
        "DATABASE_URL": "postgres://user:pass@host:5432/ocmgr",
        "OCMGR_WORKSPACE": "<workspace id>",
        "OCMGR_MCP_WRITE": "1"
      }
    }
  }
}
```

- **Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json`
  (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows); restart after editing.
- **Claude Code**: `claude mcp add datum --env DATABASE_URL=… --env OCMGR_WORKSPACE=… -- node /absolute/path/to/packages/cli/dist/bin.js mcp`, then `/mcp`.
- **Cursor**: `.cursor/mcp.json` in the project, same shape.

Full catalogue — all two hundred and eighty-three of them. Capability parity
covers this complete catalogue; compact discovery selects a smaller initial
list. `test/docs-claims.test.ts` checks these names and the count against `TOOLS`:

- **admin** (workspaces): `create_workspace` makes another workspace on this instance owned by the calling person (owners only; capped by `OCMGR_MAX_WORKSPACES`).
- **read**: `list_workspace_users`, `list_my_workspaces`, `list_agent_connections`, `get_digest`, `explore`, `list_feedback`, `list_organisation_sets`, `get_organisation_set`, `preview_organisation_set`, `list_connectors`, `describe_connector`, `get_usage`, `get_metric`, `run_query`, `describe_analytics`, `list_reports`, `get_report`, `run_report`, `get_enrichment_usage`, `list_inbound`, `get_inbound_event`, `get_setup_status`, `search_members`, `get_member`, `list_member_review`,
  `get_activity_summary`, `list_activity`, `list_busy_threads`, `get_tone_summary`, `get_community_network`, `list_network_evidence`, `list_event_attendance`, `get_review_queue`, `explain_link`, `export_members`,
  `list_crm_assertions`, `list_presence`, `get_presence_summary`, `list_notes`, `get_segment_member_status`, `list_tags`, `list_segments`, `segment_status`, `list_segment_fields`,
  `preview_segment`, `segment_history`, `list_custom_fields`,
  `list_links`, `list_audit`, `list_connections`, `get_connection_stats`, `list_connection_runs`, `list_discovered_targets`,
  `get_workspace_settings`, `list_organisations`, `get_organisation`,
  `export_organisations`, `list_organisation_aliases`, `list_organisation_exclusions`, `list_routing_rules`, `get_routing_rule`, `list_routing_templates`, `list_routing_deliveries`,
  `workspace_stats`, `list_events`, `list_event_topics`, `list_event_triggers`, `list_event_subscriptions`, `get_event_context`, `list_destinations`,
  `list_sinks`, `get_sink`, `list_sink_deliveries`, `list_judgments`, `get_destination_volume`, `list_destination_types`, `get_destination`, `list_outbox_deliveries`, `list_delivery_attempts`, `get_delivery_attempt`,
  `list_tracked_links`, `get_tracked_link`, `list_link_clicks`, `check_link_slug`, `get_tracked_link_qr`,
  `get_attribution_report`, `list_conversion_attributions`, `explain_attribution`, `list_member_link_clicks`
- **feedback** (read scope is enough, so any connected agent can report a problem): `submit_feedback` stores feedback about Datum with emails masked, then emails it to `OCMGR_FEEDBACK_EMAIL` when that and `SMTP_URL` are set, naming a signed-in sender and replying to their address. Hosted instances set it to OCMGR; a self-hosted instance that sets neither stores it only.
- **operator query statistics**: `get_db_statements` and `reset_db_statements` answer only at the terminal (`ocmgr db statements`, `ocmgr db statements reset`); served REST and MCP refuse every workspace role. The reset clears only the current database’s query statistics after confirmation, with actor-attributed audit in the initiating workspace.
- **admin erasure**: `redact_member` previews one member’s account/history scope, then requires explicit confirmation, that scope version and a non-personal reason before permanent erasure.
- **read CSV planning**: `propose_csv_mapping` returns the browser’s suggested mapping and editable column plans without importing data.
- **admin GitHub recovery**: `github_redeliver_failed` requests failed GitHub App webhook deliveries with a bounded lookback; dry-run reads delivery metadata without requesting redelivery.
- **admin import**: `import_slack_export_batch` queues metadata-only Slack history from bounded browser, CLI or API batches; `import_csv_batch` does the same for the rows of a CSV uploaded to a browser-upload CSV source (nothing is written to the import directory).
- **admin migration**: `inspect_migration`, `start_migration`, `get_migration_status`, `resume_migration`, `cancel_migration`, `get_migration_report`, `stage_migration_page`, `list_migration_records`, `run_migration_page`, `cutover_migration`. These use the same resumable engine; migration data is silent, snapshots are retained and cancellation does not erase history.
- **admin read**: `export_activity`, `export_event_attendance`, `list_pieces`, `get_connection`, `get_ops_status`, `evaluate_judgment`, `evaluate_tone` — the queue,
  the connections and the judgment provider's calibration table, which belong
  to the instance or to an owner's decision rather than to one community
- **write**: `act`, `create_organisation_set`, `update_organisation_set`, `delete_organisation_set`, `refresh_organisation_set`, `restore_default_reports`, `create_report`, `update_report`, `delete_report`, `push_presence`, `import_slack_analytics`, `add_note`, `update_note`, `delete_note`, `set_segment_member_status`, `enrich_member`, `enrich_members`, `replay_inbound`, `push_source_data`, `run_backfill`, `verify_connection`, `verify_connections`, `resolve_review_item`, `resolve_review_items`, `merge_members`, `add_identity_fragment`, `create_tag`,
  `update_tag`, `tag_activity`, `untag_activity`, `tag_member`, `untag_member`, `tag_members`, `delete_tag`, `create_segment`,
  `update_segment`, `refresh_segment`, `add_to_segment`, `remove_from_segment`,
  `archive_custom_field`, `set_custom_field`, `set_organisation_custom_field`, `unmerge_link`,
  `split_identity`, `set_workspace_settings`,
  `tag_organisation`, `untag_organisation`, `tag_organisations`, `publish_events`,
  `create_tracked_link`, `update_tracked_link`, `archive_tracked_link`, `mint_link_recipients`
- **admin** (reversible organisation aliases): `alias_organisation`, `unalias_organisation`, `exclude_organisation`, `restore_organisation`
- **admin** (custom-field definitions): `update_custom_field` changes the name, description or agent visibility.
- **read** (Outbox and protected actions) `list_gateway_actions`, `get_gateway_request`, `get_workflow_run`, `list_automations`, `list_member_timeline`, `list_community_actions`, `get_community_action`, `list_attention_items`, `get_attention_summary`, `get_attention_item`, `get_attention_preferences`
- **write** (Outbox and protected actions) `propose_gateway_policy`, `configure_workflow_reporting`, `start_workflow_run`, `automation_callback`, `report_workflow_progress`, `report_community_action`, `triage_issue`, `set_attention_preferences`
- **admin** (Outbox and protected actions) `decide_gateway_request`, `decide_run_link`, `list_run_link_addresses`, `update_run_link_address`
- **read** (Outcomes) `list_outcomes`, `get_outcome_report`
- **admin** (Outcomes and webhooks) `preview_outcome`, `save_outcome`, `list_signal_webhooks`, `create_signal_webhook`, `manage_signal_webhook`
- **admin** (gateway): `create_gateway_server`, `update_gateway_server`, `delete_gateway_server`, `connect_gateway_server`, `list_gateway_servers`, `get_gateway_server`, `set_gateway_policy`, `preview_resolution`. Read scope: `list_resolutions`.
- **admin** (SCIM): `get_scim_connection`, `create_scim_connection`, `rotate_scim_token`, `revoke_scim_token`, `remove_scim_connection`. Owner-only provisioning; token issuance is withheld on hosted MCP.
- **admin** (SSO): `list_sso_domains`, `add_sso_domain`, `verify_sso_domain`, `remove_sso_domain`, `get_sso_provider`, `set_sso_provider`, `remove_sso_provider`, `test_sso_provider`. Owner-only OIDC configuration and DNS verification (ADR 0050); client secrets never cross hosted MCP.
- **admin (gateway clients)**: `list_enterprise_clients`, `add_enterprise_client`, `update_enterprise_client`, `rotate_enterprise_client_secret`, `remove_enterprise_client`. Owner-only per-workspace confidential OAuth registration. Hosted MCP permits private-key creation and withholds secret issuance (ADR 0056).
- **admin** (enterprise trust): `list_trusted_issuers`, `add_trusted_issuer`, `update_trusted_issuer`, `remove_trusted_issuer`. Owner-only discovery and policy configuration (ADR 0056).
- **admin** (access): `disconnect_agent` revokes a workspace OAuth grant.
- **reconnect** (read scope is enough, so any member can undo a Disconnect on their own grant): `reconnect_agent` restores only the calling person’s disconnected enterprise grant; an owner cannot reconnect someone else.
- **admin** (API keys): `create_api_key`, `list_api_keys`, `revoke_api_key` — creation needs an admin session over REST; hosted MCP always refuses it. Local stdio permits these three with `OCMGR_MCP_WRITE=1` under the operator's database access.
- **admin** (source credentials and encryption): `configure_presence`, `sync_presence`, `export_presence`, `create_connection`,
  `connect_connection`, `prepare_connection_webhook`, `update_connection`, `rotate_workspace_key`
- **admin** (they post into Slack or Microsoft Teams): `create_routing_rule`,
  `update_routing_rule`, `delete_routing_rule`, `send_routing_test`,
  `send_member_card`, `send_organisation_card`
- **admin** (it decides where a community's events go):
  `start_event_delivery`, `cancel_event_subscription`, `create_destinations_portal`, `send_destination_test`, `send_member_to_agent`, `send_organisation_to_agent`, `create_destination`, `update_destination`, `delete_destination`, `enable_destination`, `disable_destination`, `rotate_destination_secret`, `retry_event_delivery`
- **admin** (they write records into somebody's CRM or warehouse, ADR 0031):
  `create_sink`, `update_sink`, `delete_sink`, `verify_sink`, `backfill_sink`,
  `send_to_sink`, `send_sink_test`, `retry_sink_delivery`, `close_sink_erasure`, `resolve_hubspot_conflict` — these sends reach the far side:
  `verify_sink` creates a custom property, `send_sink_test` upserts one real
  record, `backfill_sink` walks every member a filter selects into it, and
  `retry_sink_delivery` sends one failed delivery again. `send_to_sink` queues a
  confirmed selection through the same worker. `close_sink_erasure` defaults to
  closing a held erasure without sending deletion. Its explicit
  `action: confirm_vendor_deletion` releases analytics erasure held for every
  non-`member_id` key (email/custom field), including the customer's product
  data at the vendor. Both actions require confirmation and a reason, are
  audited and idempotent; member-ID analytics erasure stays automatic.
- **admin** (they change how many people this community has, in one call):
  `bulk_unmerge`, `undo_bulk_action`, `classify_non_person_accounts`, `clear_non_person_account`
- **admin** (it replaces every stored attribution answer in the workspace): `rebuild_attribution`
- **admin** (it stops one link for everybody it was sent to; only an owner or the operator decides that): `takedown_tracked_link`
- **admin** (it decides whether a forwarded link's clicks are a member's): `clear_link_click_suspect`

Resources `ocmgr://docs/{setup,connectors,api}`, prompt
`setup_ocmgr` and the five `workflow_*` recipes documented in `https://ocmgr.com/docs/agents/workflows`. `https://ocmgr.com/docs/reference` is the full table with each tool's CLI command
and its REST route; `docs/mcp-smoke.md` is the checklist, with an
`@modelcontextprotocol/inspector --cli` line for every one of the two hundred and eighty-three
tools (a test asserts the count in the doc matches `TOOLS.length`, so it cannot
go stale again).

`explore` (ADR 0042) runs a JavaScript async function body over 72 explicitly
allowlisted reads. Search ranks OR tokens by name > title > description with
plural/prefix matching; help returns bounded input/output schemas. `ocmgr.call`,
`ocmgr.search` and `ocmgr.help` cross a JSON-only
IPC bridge to existing handlers; hosted access refreshes before each operation.
QuickJS/Wasm lives in a disposable child with a 10s deadline, 64MB guest memory,
512KB stack, 50 calls, two concurrent operations by default and bounded results/logs.
`ocmgr.call(name,args,{pick:[...]})` projects dotted paths in the host before
byte accounting. `ocmgr.budget()` reports callsLeft, msLeft, resultBytesLeft and
checkpointBytesLeft; checkpoints have separate 64KiB space from the 1MiB cumulative
result budget. Every response includes calls/ms/bytesIn/bytesOut/peakCheckpointBytes
stats. Limit stops and partial returns carry a signed one-hour continuation token;
pass it with identical code, read progress with `ocmgr.resume()` and use the fixed
`ocmgr.cutoff()` in date filters. Member/activity/thread/organisation cursors bind
filters and sort, but pagination is not a historical snapshot.
`OCMGR_EXPLORE=off` refuses it across REST, CLI and MCP. See `https://ocmgr.com/docs/agents/mcp#read-only-code-exploration` for
limits and `packages/mcp/src/explore/allowlist.ts` for every exclusion reason.

Three rules hold across the surface and are tested, not just documented:
**nothing here is destructive except `redact_member`**, the one erasure path,
which says so with `destructiveHint` (a merge is a link, "not the same" is a
revocable assertion, a fragment is an append-only observation), **reads are
minimal by default** — search returns no addresses, `get_member` needs `fields`
before it returns any, the review queue masks them, and message text is never
returned by graph tools because it is never stored in normalised records. Inbound transport payloads have separate gated inspection and 14-day expiry (ADR 0021) — and **`write` does not overrule a
person**: a *pinned* merge is somebody's explicit decision, and undoing one
(with `unmerge_link`, or by sweeping it up in a `split_identity`) needs the
`admin` scope over REST and a reason on the audit row. Over stdio MCP an agent
cannot undo a pin at all; at a terminal it is `--force --reason`.

Undoing a merge also **records that the pair are not the same people**, whenever
the removal actually separates them. Nothing in the matcher reads removed links
— `match` consults `negative_assertions` and nothing else — so without that the
next `match --all` re-creates the merge somebody just undid. `allow_relink`
(`--allow-relink`) opts out, for a merge undone because the evidence was thin
rather than because the people are different.

Stdout is the JSON-RPC transport: nothing but protocol may be written there. If
a client reports a parse error, something printed to stdout.

## The hosted MCP endpoint (ADR 0009)

The tool catalogue, compact by default and filtered by live scopes for `tools/list`, over streamable HTTP, at
`https://<host>/mcp/{workspace}` — the URL somebody pastes into Claude.ai,
ChatGPT, Cursor or `claude mcp add --transport http`. The instance is its own
OAuth 2.1 authorization server (`@better-auth/mcp` + `@better-auth/cimd` + the
JWT plugin, all in `packages/auth`); the endpoint is the protected resource
(`apps/api/src/mcp.ts`). `https://ocmgr.com/docs/agents/client-setup` is the page for whoever is
connecting one; `https://ocmgr.com/docs/agents/mcp#the-agent-surface-by-address` has the address table.

Hosted compact discovery lists `explore`, thirteen essential reads, `submit_feedback`
(so every connection can report a problem) and every write or admin tool allowed
by live scopes, except `get_db_statements` and `reset_db_statements`, which are direct-call/full-list operator diagnostics. The essential reads are `search_members`,
`get_member`, `get_event_context`, `list_event_subscriptions`, `get_setup_status`,
`list_connections`, `list_connectors`, `workspace_stats`, `get_metric`, `run_report`, `list_member_timeline`, `list_outcomes` and `list_my_workspaces`: identity
lookup, event context and ownership, then setup progress, configured sources,
available connector kinds and workspace counts, the tested metrics a
dashboard client charts, a saved chart shown as Datum renders it, member history, outcomes and the person's other
workspaces with their own MCP addresses, since a connection reads one workspace (Claude Data
and Claude.ai treat an unlisted tool as absent). `run_report` carries
`_meta.ui.resourceUri` `ui://datum/chart.html`, an MCP Apps view
(`packages/mcp/src/chart-app.ts`) that shows the PNG, the SVG, or the light and
dark SVGs the server adds to result `_meta` for other formats (standard agent
privacy only), so the agent neither redraws the chart nor explains how it was drawn. The same compact selection applies to stdio;
its write/admin tools keep their existing permission refusals. All handlers remain
registered, including unlisted reads, so ground rule 1 still covers all 283
capabilities. Compact listing does not change REST, CLI or direct calls. Compact
and act listings omit output schemas; full listings and explore's `ocmgr.help`
retain them. Registered output schemas still validate results in MCP SDK 1.32.0;
results keep both `structuredContent` and the JSON text block.
Initialization instructions name unlisted reads without schemas and direct agents
to explore's search/help; reads outside its allowlist must be called
directly. Scope-withheld tools still return FORBIDDEN (or the write-scope HTTP
403 step-up), never tool-not-found. Hosted `create_api_key` and `set_sso_provider` are always withheld.
Use `?tools=act` or `OCMGR_MCP_TOOLS=act` for agent workflows: `explore`, the thirteen
essential reads, `submit_feedback`, and `act` only with write access. Hosted lists have 15/16/16
tools for read/read+write/admin; stdio has 15 without writes or 16 with them.
Use explore for reads and act for gateway vendor calls with `dry_run`
and `plan_hash`. Use a normal connection, REST or the CLI for administration;
unlisted permitted tools remain callable by name.
Use `?tools=full` on the hosted URL or `OCMGR_MCP_TOOLS=full` for all allowed
schemas. Initialization points to `ocmgr.help` or full mode for output schemas.
Other explicit values, including empty or `compact`, are refused on connection.
Measure all three modes with `node --import tsx scripts/mcp-tool-list-size.ts`
after a workspace build. The compact hosted read list measures 25,054 bytes
against a budget of 25,160.

Six things about it that are not obvious from the outside:

1. **One resource per workspace, and the workspace comes from the token.** A
   token's `aud` is `https://<host>/mcp/{workspace}` and must match the URL it is
   presented at exactly (RFC 8707). There is no workspace picker on the consent
   page: the URL somebody pasted has already chosen.
2. **Scopes are `read`/`write`/`admin`, capped by the person's role**, and the
   cap is applied twice — once by the consent page, so the token is honest, and
   once by the resource server against the *live* membership on every request,
   so a demotion or a removal takes effect before the token expires.
3. **Writes are attributed to the person who connected the agent**, not to the
   agent. That is the entire reason for OAuth rather than a shared key, and it
   is why `actorFor` returns `{type: 'user'}` for an OAuth principal.
4. **An API key still works at the same URL**, with the same scope rules, so a
   script that reads `/v1` needs no browser to reach MCP.
5. **The server is rebuilt per request** and keeps no session: a handler closes
   over the caller's own `ToolContext`, and a server held across requests would
   be a server bound to whoever connected first. `GET` and `DELETE` are 405.
6. **Disconnecting is immediate.** An access token is a JWT and cannot be
   recalled, so the resource server checks on every request that the consent is
   still on file. Settings → Agents & connectors is where the button is.

`OCMGR_PUBLIC_URL` must be https (loopback excepted, for development), and
every OAuth identifier is derived from it — the issuer, each workspace's URL,
each token's audience. It cannot come from a request header: a resource
identifier that changed with the `Host` a caller sent would be an audience an
attacker chooses. `ocmgr doctor`'s `agent_auth` check asks the four
questions that fail silently.

## Running the REST API

`ocmgr serve` starts the HTTP process: `/healthz`, `/openapi.json`, the
native `/v1`, Common Room's Core API v1 at `/community/v1`, and their API v2 —
partially — at `/api/v2` (ADR 0022).

```sh
export DATABASE_URL=postgres://…
export OCMGR_WORKSPACE=<id>
ocmgr apikey create --scopes read,write --name "my laptop" --json   # the token is printed once
ocmgr serve --port 3000 --public-url https://ocmgr.example
```

### Signing a human in

`serve` mounts `/auth/*` and the web UI's sign-in page when
`OCMGR_AUTH_SECRET` and `OCMGR_PUBLIC_URL` are both set
(`doctor --init` writes both; the URL defaults to the compose stack's
`http://localhost:3000`, and `--public-url` sets the real one). Without them there is no sign-in surface at
all — a supported way to run this, and what the UI says instead of showing a
form nothing answers.

Nobody can invite the first owner, so the terminal does:

```sh
ocmgr admin user create --email you@example.com --json   # prints .signInUrl
```

The link is always in the command's own output (`.signInUrl`), and emailed as
well when `SMTP_URL` is set; the command does not write it to the server log,
so its output is the only copy without SMTP. It is never dropped silently,
because it is the only way in; running the command again issues a fresh one.
Everybody after the first is invited from Settings → Members.

Keys and people are related, not interchangeable: `POST /v1/api-keys` needs a
**session** with `admin`, because a key that could mint another key is a
credential that never expires however often it is rotated. `ocmgr apikey
create` at a terminal stays as the bootstrap — whoever runs it already has
`DATABASE_URL`. Keys record who issued them, and a key issued by a person is
revoked when that person leaves the workspace (every membership ending goes
through `endWorkspaceMembership`; terminal-minted keys have no issuer and stay);
`https://ocmgr.com/docs/agents/rest#keys-belong-to-people` has the whole story.

`apikey create` prints the secret exactly once — it is stored as a SHA-256 and
exists nowhere else — along with the `curl` that proves it works. `apikey list`
shows prefixes, scopes and last use, never secrets; `apikey revoke <id>` stops a
key without removing the record of who issued it.

Then, from anywhere:

```sh
curl -s localhost:3000/healthz                    # process + `select 1`, no credential needed
curl -s localhost:3000/openapi.json | jq .paths   # generated from the same Zod schemas as the tools
curl -s -H "Authorization: Bearer ocmgr_live_…" localhost:3000/v1/members
curl -s -H "Authorization: Bearer ocmgr_live_…" \
  -X POST -H 'content-type: application/json' \
  -d '{"id":"u-1","fullName":"Ada Lovelace","email":"ada@example.com"}' \
  localhost:3000/community/v1/source/12345/user
curl -s -H "Authorization: Bearer ocmgr_live_…" \
  "localhost:3000/community/v1/members?email=ada@example.com"
```

Every `/v1` route is one of the MCP tools at a second address: `apps/api`
mounts them *from* `packages/mcp`'s `TOOLS`, reading each tool's `route` and
parsing with its Zod input, so the three columns of the parity matrix cannot
drift apart. `apps/api/test/parity.test.ts` checks the route ↔ tool half against
a running app; `packages/cli/test/parity.test.ts` checks tool ↔ CLI.

| Concern | Where |
|---|---|
| Auth | Three credentials, one `Principal` (ADR 0012, ADR 0009). A **session cookie** from `/auth/*` — magic link, or GitHub/Slack when configured — scoped to the session's active workspace and the person's role there: `owner` → `admin`, `member` → `read` + `write`. An **API key**, `Authorization: Bearer ocmgr_live_<id>_<secret>`, hashed lookup, scopes `read` / `write` / `admin` (each implies the ones below it). Or an **OAuth access token** at `/mcp/{workspace}`, whose workspace is its `aud`, whose person is its `sub`, and whose scopes are intersected with that person's live role on every request. A bearer token is resolved as the kind it claims to be or refused; it never falls back to the cookie beside it. |
| Errors | `{"error": {"code", "message", "hint"}}` with the codes in the table above, plus `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `RATE_LIMITED` (429) and `NOT_IMPLEMENTED` (501). The compat routes render the same failures in Common Room's shapes. |
| Rate limits | Per key, 600/minute by default (`--rate-limit`, `--rate-interval`), in-process. |
| Erasure | `POST /v1/members/{id}/erase`, CLI/MCP `redact_member` and owner UI preview then confirm; compatibility `DELETE /community/v1/user/{email}` remains. Admin scope only. |

`https://ocmgr.com/docs/agents/compatibility` is the migration page: what is drop-in, what is partial,
both 501 lists, and the trusted-connection policy that decides whether a pushed
email address can merge two people. `/api/v2`'s 501 list is a product position
rather than a backlog — lead scores, prospector data, website visits, news,
job openings, tech stacks, industries and the rest of the enrichment class —
and a test enumerates every path in the vendored spec to keep it honest.

## The two Slack connectors

There are two, and which one an install uses decides whether matching works
without a human.

| Kind | Credential | Reads | Emails |
|---|---|---|---|
| `slack-export` | none (a ZIP path) | full history on any plan, including channels the bot never joined | **none** in an ordinary export; a compliance export carries them, verified only for the workspace's own signed-in members |
| `slack` | `SLACK_BOT_TOKEN` | the member list, channel membership, and — opt-in — history the bot can see | `profile.email`, via `users:read.email` |

An ordinary Slack export carries no email addresses: 0 of 3,518 identities across two real
communities, and 0 of 750 in a third (a compliance export does, read under the
Web API's verification rule). Since ADR 0006's deterministic tier is
mostly verified email, an **export-only install has almost no deterministic tier**
(only two exports pinned to the same `teamId` link an account to itself) —
every other duplicate account goes to the review queue, and the auto-link rate that
the fixture harness shows (80.4% of links from the deterministic tier, and
verified email alone 50.3% of *every* link — 62.5% of the deterministic ones)
does not materialise. Say so when someone
reports poor matching on a Slack-only workspace before touching the weights.

Setting one up: `ocmgr connection setup slack` prints the human step
(create the app at <https://api.slack.com/apps> from `deploy/slack-manifest.yaml`,
install it, copy the `xoxb-…` token). `ocmgr connection verify <id>` then
reports `details.emailScope` — `false` means the scope was dropped during
install and the connector will read no addresses at all. It stays `ok: true`,
because a workspace can legitimately run without them; the message shouts.
`details.emailSeenOnProbe` is the weaker corroboration beside it — whether one
of the first ten *people* on the member list had an address — and is `null`
rather than `false` when those ten were all bots. The message also ends with the
`connection update` call that pins the connection to the team the token belongs
to; it is printed with the ids filled in so it can be run as it stands.

The `slack` and `teams` connectors can be **routing destinations**. Slack
exports have no token and cannot post. Verification reports posting access in
`details.chatWrite` and DM access in `details.imWrite`.

Both are worth running together on a workspace with real history: the export
brings years of activity, the API brings the addresses that link it to GitHub.
They are separate connections with separate identities, and the API's member
list is what the matcher then joins to everything else. **Pin both to the same
`teamId`** — `verify` reads it off `auth.test` on one and off `users.json` on
the other, and prints the `connection update` that stores it. It is what tells
the matcher the two are one workspace read twice: the account ID alone then links
an account to itself (`same_account`), two people who share a name
across them pay the same-source penalty as the homonyms they probably are,
and one address on an account in each counts once against the shared-mailbox cap
(ADR 0006 amendment 2026-09-09). Unpinned, both fail open.

`spike` takes `--slack-token-from-env` (with `--slack-history`) for the API
connector, named for the credential rather than the source: `--slack` beside the
existing `--slack-export` would not say which of the two it meant.

## Segments (ADR 0023, ADR 0025)

A segment is a saved filter, and `segments.definition` is jsonb — which is
exactly the licence `packages/core/src/segment-filter.ts` exists to withdraw. A
filter is a strict tree of `{all}` / `{any}` / `{not}` over conditions naming
one of **thirty-five** fields — contact, activity, organisation — each with the
operators its type takes, nested at most four deep and holding at most fifty
conditions. Every object is `z.strictObject` for `RoutingFilter`'s reason: a
misspelled operator is refused at the call that saved it, naming the path
(`all[1].op`), rather than matching nobody for a fortnight. The vocabulary is
deliberately closed and deliberately smaller than a competitor's panel — no
revenue, funding, tech stack, industry or sentiment, because none of it is a
thing this graph holds — and `activity.title` searches *titles* only, because
message text is not stored (ADR 0007). `segmentPredicate(tx, definition)` in
`packages/engine/src/segment-filter.ts` is the **one** compiler: `segments
status`, the membership materialiser and `/api/v2` all go through it, the four
legacy keys (`query`, `source`, `company`, `activeSince`, `tags`) are mapped
into the same tree by `legacyToFilter` rather than compiled beside it, and
`null` from it means "explicit membership only", never "everybody". It compiles
to EXISTS subqueries only — a join would return a member once per account and
make `count(*)` lie — and `within_last` is evaluated against `now()` in SQL, so
a materialised membership may go stale and be re-evaluated. A segment may not
reach itself through `contact.segments`, checked when it is saved and again
when it is compiled. `https://ocmgr.com/docs/segments/language` is the page, with the field table; a
repo test keeps that table and `SEGMENT_FIELDS` in step.

## Routing to Slack and Microsoft Teams

Both providers share the routing worker, delivery receipts and card builders.
See the [Teams setup instructions](packages/mcp/resources/connectors.md#microsoft-teams-routing).
Each Teams connection uses delegated Microsoft Graph access for one team.
Roster observations use connection-scoped generic identities with unverified
email. Teams rechecks live membership before sending or editing a DM. The
existing `slack_ts` column holds the Graph message ID for Teams deliveries.

**A rule direct-messages your team, never the community.** A card in a channel
is a room the customer's colleagues chose to be in; a DM is a notification on
somebody's phone about themselves, from an app they never installed. So a
`user` destination must be *team* — a verified `team_domains` email or the
reserved `team` tag, the same definition `packages/engine/src/team.ts` gives
every headline count — and `assertDmDestinationIsTeam` is applied at rule
creation (enabled or not), when a rule is moved onto a person, in
`claimUserTest`, and in `directMessageChannel`, which every DM on every surface
goes through. That last one is why its `run` is required rather than optional.
`slackUserIdForEmail` resolves team members only, so `--user-email` cannot be
used as a people-search, and `runDiscover`'s `canDirectMessage` drops the rest
from the picker. Outreach is a stated non-goal; do not add a path around this.
A rule may also watch a **segment** instead of a source (`segment.entered` /
`segment.left`, ADR 0036): `route.segment_sweep` turns the event log's
membership changes into deliveries keyed `(rule_id, event_id)`, and the card is
the same member card under the same team-only DM rule.

**Rules are data.** `routing_rules` holds `{source, event_types[], filter,
destination}`, where a destination is a channel *or* a person (`destination_kind`);
Slack DMs need `im:write` as well as `chat:write`. Teams uses `Chat.ReadWrite`,
`User.Read` and `TeamMember.Read.All` for staff chats. Both cache the conversation
in `dm_channels` once per connection and person. `RoutingFilter` is `.strict()`, so a rule saved with `channel_id`
(singular — the plausible typo) is refused at the call that made it rather than
matching nothing for a fortnight. `not_team` defaults to **true**: routing is
about what the community is doing, and a channel that also relays your own
colleagues is one people mute within a week.

**Exactly-once is a unique constraint.** `deliveries` is unique on
`(rule_id, activity_id)`, so a webhook delivered three times, a backfill
re-reading a page and two workers racing all converge on one row and one post.
What is left is a window between the provider accepting a post and the row being
marked `sent` — a crash there re-posts. That is deliberate and measured:
marking sent *before* posting turns a crash into a message nobody receives, and
a duplicate is a smaller harm than a silence.

**ADR 0007 holds all the way to the card.** Titles and metadata, never message
text. The builder is handed named fields rather than a payload, so a workspace
with the retired `store_message_text` opt-in set does not change what a card can carry, and the
subject is assembled attribute by attribute rather than through `getMember`'s
`profile` group — no email address ever reaches a channel. Everything
interpolated goes through `escapeMrkdwn` (`&` first, or `<` becomes `&amp;lt;`),
so an issue titled `<!channel>` notifies nobody. The Teams renderer escapes
the visible text again for HTML.

**A failure retrying cannot fix is not retried.** A lost Slack `chat:write` grant
or a Teams authentication failure holds queued cards. Source ingest keeps running. Restoring access
releases cards under 24 hours old (older cards are skipped as `held_too_long`).
An `im:write` `missing_scope`,
`channel_not_found`, `not_in_channel` and friends mark the delivery `skipped`
with the reason on the row and on the rule in Settings — not six attempts over
an hour ending in a dead letter that says "ratelimited". `ocmgr routing
deliveries --status skipped` is the first thing to run when somebody reports
that routing is broken.

## Hosted subscriptions

This repository takes no money. Signup, checkout, invoices and subscription state
belong to the hosted control plane in the internal repository, and there is no
Polar client, plan, tier, allowance or price here. `packages/auth/src/polar-webhook.ts`
keeps its old name but has nothing to do with Polar: `signForward` signs every
control-to-cell message and `verifyForward` checks it.

**One row, sent by the control plane.** On an instance with `OCMGR_HOSTED=1` and
`OCMGR_POLAR_FORWARD_SECRET`, `POST /webhooks/control/hosting` takes a signed
`{status, readOnlyAt, pausedAt, endsAt, manageUrl, sentAt}` and stores it in
`ops.hosting_state`. Only a strictly newer `sentAt` replaces the row. The receiver
rejects a `sentAt` more than five minutes ahead of its clock. The control plane
sets both cutoffs, which may be in the future. No row means fully open, so a
cell whose control plane is unreachable keeps working. A self-hosted instance
mounts neither the route nor the gate.

**The gate stops writes and never stops reads.** From `readOnlyAt`, writes on
`/v1`, `/community/v1`, `/api/v2`, connection setup and hosted MCP (including
subscription creation and refresh) answer `402 PAYMENT_REQUIRED`. Reads, search,
export and the web UI stay available. API keys, SCIM, agent disconnection,
subscription cancellation, existing automation callbacks, member erasure and
sink erasure decisions still work. Sink retries require a stored `redact` or
`dissolve` action. From `pausedAt`, ingest, publication, sinks and routines wait
too. Erasure notices (`member.redacted` and `subject.erased`) and sink cleanup
still go out. Non-payment never deletes data. Normal retention periods still
apply, including 14 days for signal deliveries. See `apps/api/src/hosting-gate.ts` and `movementPaused`.

**Nothing inside `db.tenant()` can change it.** `ocmgr_app` may only read the row;
`createHostingWriter` holds the owner-role handle, and the signed route is its only
caller. `workspace_stats.hosting` is what every surface reports.

The `plan_*`, `polar_*`, `usage_cap_events` and `usage_alert_fraction` columns of
`workspace_settings`, and `usage_days.billed_at` and `submitted_count`, are unread
and wait for a contract migration in a later release.

## Layout

`packages/jobs` (pg-boss: `defineJob`
opens the tenant transaction before a handler runs, `defineSystemJob` for the
few with no workspace) and the routing modules in `packages/engine`
(`routing.ts`, `routing-match.ts`, `routing-message.ts`, `routing-jobs.ts`) are
the newest additions.

Analytics (ADR 0032): `run_query` and `describe_analytics` use the read-only
analyst handle and SQL guard. `analytics.refresh` runs hourly and after a full
profiles rebuild; private rollups expose only tenant-filtered barrier views.

Saved reports: `list_reports`, `get_report`, `restore_default_reports`, `create_report`, `update_report`,
`delete_report` (soft), and `run_report` share SQL and Vega-Lite validation.
Report updates also pin up to six reports to Home.

Usage (ADR 0034): `usage_days` holds derived UTC-day counts, written only by the
owner-role rollup. `get_usage` / `ocmgr usage` / `GET /v1/usage` and Settings →
Usage show this month and last, with backfill separate, and on an instance with
extra workspaces the month of every one on it. It is a report:
nothing is charged, capped or alerted on from it.

**Agent privacy** (ADR 0047): `workspace_settings.agent_privacy` is `standard`, `masked` or `pseudonymous`. Hosted MCP, stdio, explore, agent-purpose `/v1` keys, MCP Events, routines and send-to-agent follow it; ordinary CLI, sessions, integration keys, webhooks and sinks retain their gates. `invokeTool` applies declared output privacy paths; every tool must classify its output in `tool-privacy.ts`, with schema paths checked by tests, and `packages/mcp/test/agent-privacy-sweep.test.ts` calls every tool with canary data, so a new tool needs a sweep entry. Its `refuse` annotations are checked before the handler outside standard: files and rendered content (every `export_*`, `mint_link_recipients`, `run_report` as csv/svg/png), new or retargeted destinations and sinks, turning `events_include_personal_data` on, and integration-purpose keys; `agent_visible: true` is refused on every agent channel. Masked mode masks every address in a result. Pseudonymous references are `memberRef`/`memberLabel`/`memberResolvable` (`{{datum:<member id>}}`) beside an object's own keys; code identifiers stay `ocmgr`. The analyst transaction suppresses `display_name`, small-organisation names and activity and thread titles before SQL expressions. Custom values need `agent_visible`. This is pseudonymisation, not anonymisation. Gateway resolution and `act` are built; embedded/ephemeral references and piece actions are built; sensitive custom fields wait for a customer.

**Gateway servers** (ADR 0047 Phases 2–4): `/mcp/{workspace}/gateway/{slug}` is a stateless,
per-server OAuth resource (API keys also work). Whole-value references resolve under
policy in one tenant transaction with a value-free `member.fields_resolved` audit,
committed before bounded pinned upstream I/O. Responses apply injected-value and
graph-email redaction, encrypted 24-hour same-server ephemeral references and binary withholding. `embed: true` permits embedded references with preview/plan positions. `phone` is ephemeral-only. `ephemeral_refs` is vault-encrypted with a keyed per-server deduplication hash; rotation refreshes hashes. A `kind: piece` gateway names an existing piece connection and reviewed `catalogue/actions` mapping; props need their own field allowlist as well as policy. HubSpot create_contact uses the existing pinned custom_api_call through the isolated action runner. `tools/list` needs
read; all upstream calls need write. Admin configuration/preview and read-only
resolution history have CLI/REST/MCP parity (283 tools).
See `https://ocmgr.com/docs/agents/client-setup#gateway-servers` for the policy and setup.

**Act** (ADR 0047 Phase 3): `act` / `ocmgr act --code <js>|--file <path> --json` /
`POST /v1/act` is the write-scoped code-mode sibling of explore and an agent
channel on every surface. It retains explore's read allowlist; Datum writes
remain outside it. `ocmgr.gateway`, `gatewaySearch` and `gatewayHelp` use registered
servers, live schemas and parent-side resolution/redaction. Use Datum's own MCP
endpoint for multi-vendor workflows; `act_only` policies refuse direct gateway
calls. Dry-run with `--dry-run`, inspect the complete plan, then pass `--plan-hash`;
`require_plan_over` defaults to ten members and is also enforced at runtime.
No elicitation is implemented. Limits are 60 seconds including preview, 25 calls
and 100 members by default (policy maxima 100/1,000), one run per workspace and
two per process. Signed continuations preserve the journal run key; rerun identical
code and gateway order to replay redacted results. A fresh run can repeat writes.
Declared upstream string idempotency keys receive the call key when omitted;
a crash between upstream success and journal commit can repeat one call.
The 30-day journal retention and erasure exception are in ground rule 2.
`node --import tsx scripts/act-token-comparison.ts` measures the 40-member,
two-vendor fixture without a database, network or model; ADR 0047 §8 records the
bytes and `ceil(chars/4)` estimate, including a separate reviewed-plan comparison.

**Community network** (ADR 0043): `get_community_network` / `ocmgr network graph` / `GET /v1/network` ranks distinct reply connections and bounded exact bridges. `list_network_evidence` / `ocmgr network evidence` / `GET /v1/network/evidence` pages safe source evidence for a member or pair. `activity_contexts` is append-only source attribution, separate from matching; new imports only, never a retrofit of already imported activity.

**Observed event attendance** (draft ADR 0044): `list_event_attendance` / `ocmgr attendance list` / `GET /v1/event-attendance` pages confirmations for one member across current accounts and events, or one configured Circle event. `export_event_attendance` / `ocmgr attendance export` / `GET /v1/export/event-attendance` streams all matching pages as admin-only CSV/JSON. Occurrence time is unknown; original receipt observation time survives replay. These insert-only, erasure-aware facts are never contributions. Each is also stored as a `circle.event_attended` activity dated by its receipt, as Circle quiz results (`circle.quiz_*`) and Tightknit's awards, registrations, journeys and milestones (`tightknit.*`) are, so that webhooks, workflows and sinks carry them (`packages/engine/src/recorded-milestones.ts`).

**Tracked links** (ADR 0046): off unless `OCMGR_LINKS=on`, and while off every link tool refuses with `CONFIG` naming the switch and ingest stores no attribution. `create_tracked_link` / `ocmgr links create` / `POST /v1/tracked-links` and ten siblings (`https://ocmgr.com/docs/reference`) keep workspace-owned short links on the `OCMGR_LINK_POOL_HOSTS` domains or the instance's own `/l/<slug>`. A slug, once used, is held forever by its link (`link_slugs` is unique on `(host, slug)` across workspaces and insert-only); custom slugs are refused on the instance host and against a reserved list. On a hosted instance (`OCMGR_HOSTED=1`) a pool domain, or the instance host, needs a workspace owner with a verified email, and is refused `FORBIDDEN` otherwise; a self-host operator's pool domains are their own and carry no bar. `takedown_tracked_link` (admin scope, or `ocmgr links takedown` by id or short URL at a terminal) stops one link without touching its host, and only the operator restores it. Recipient tokens are minted per segment as CSV only, stored as SHA-256 and capped per day (`OCMGR_LINK_DAILY_MINT_CAP`); a token opened from three networks in a UTC day stops being evidence that day, so that day's clicks are marked `suspect` (`clear_link_click_suspect` undoes it). A connector may hand a registration `ActivityAttribution` (five UTMs, a click token, a referrer host, an ad network; an email-shaped value is refused, and an ad click ID is reduced to its network before storage), stored insert-only in `activity_attributions`; a value that does not conform is dropped rather than refusing the delivery. `resolve_tracked_link(host, slug)` is the one pre-tenant read, executable only by `ocmgr_sweeper`. The redirect (`apps/api/src/link-redirect.ts`) answers `/l/<slug>`, `/l/<slug>/q` (a QR scan, `via = qr`) and `/l/<slug>/<token>` on the instance host, and the same three at the root of a pool or verified custom host, chosen by `Host` before any router so a link domain serves nothing else of the app (they are in `REST_WITHOUT_TOOL`); with the switch off all of it is 404. A 302 with the link's own UTMs; retired slugs still redirect, archived links answer 410. Resolutions are cached in-process for 60 seconds and a stale entry still redirects when the database cannot answer; a cached miss costs nothing; an uncached slug or `Host` is charged to the client (its /64 on IPv6), or past that to a small global overflow, before any lookup and coalesced per key, a stale entry stands in for five minutes at most, and lookups and inserts together hold at most a quarter of the pool (`sidePathSlots`); the click insert has a 250 ms budget and fails open into `clicksDropped` on `/healthz?deep=1`, with no queue job per click. A recipient token is looked up by hash and never forwarded; `Sec-GPC: 1` records an anonymous, hashless click; no client address is stored or logged for a redirect. User agents are classified from data in `packages/core/src/link-user-agents.ts` (preview, bot, scanner rows are kept and never counted). `links.compact` folds anonymous clicks older than 13 months into `link_click_days`; `doctor`'s `link_host` check asks every pool domain's `/healthz` for this instance's fingerprint. The resolver (hand-off 30) credits each conversion — an event registration, a join, a form, a sign-up — to a link in strict precedence: a reported click token, then a UTM tuple naming exactly one link (only if no tuple matches, a generated slug in `utm_content` naming exactly one link), then the member's own latest click inside a fixed window (seven days before an event registration on a link to that event, 24 hours before anything else); anonymous, bot and suspect clicks never attribute. Answers live in `conversion_attributions`, `attribution.sweep` resolves new conversions every five minutes (a week's lookback), and a merge or split re-resolves its members inside the profile recompute that made it. What a source reported for a conversion no link explains is shown beside the links, never as one: `reported` on the report (Links, "Where signups came from"), `firstCameVia` on a member and `reportedSource` on an activity. A re-read Luma registration stored without an attribution gains one (`fillActivityAttributions`), and `attribution.sweep` picks it up by the time it was filled in. `get_attribution_report` reads the last 90 days unless given `since` or an event, and `rebuild_attribution` commits a page at a time. `get_attribution_report`, `list_conversion_attributions`, `explain_attribution` and the admin `rebuild_attribution` (`ocmgr attribution report|conversions|explain|rebuild`) refuse with `CONFIG` while the switch is off, and leave your team out unless `team: true`.
