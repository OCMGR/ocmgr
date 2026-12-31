# Contributing connectors

## Add a connector

The [shared runtime coverage](https://ocmgr.com/docs/sources/community-platforms#existing-connectors-use-the-shared-infrastructure)
explains which existing connectors support optional recurring sync, which remain
explicit imports, and how durable checkpoints and webhook replay apply to each.

Connectors implement the contract in `packages/core/src/connector.ts` and live
under `packages/connectors/*`. Each declares a setup descriptor — inputs, human
steps as `{human_url, what_to_say}`, and a verification call — which is what
`ocmgr connection setup <kind>` prints. See ADR 0005.

For an OAuth app the customer creates, add `setup.ownApp` (see Google Sheets and
HubSpot for examples). Each numbered step owns its `title`,
`instruction`, labelled `values`, optional `warning` and console `link`.
Value `kind` is `url`, `scope`, `scopes`, `events`, `choice`, `text`, `empty`
or `after_connect`. URL/scope/event values default to copyable. Arrays render
as chips; strings with URL/scope kinds render as monospace copy boxes. `empty`
shows “Leave empty”; `after_connect` shows a disabled box and its `note`. Neither
needs a `value`. `group` labels scope rows such as “Required” and “For destinations”.
Explicit `copy: true` and `mono: true` support multiline manifests. Legacy
untyped values are still accepted.
`inputs` names fields in `setup.inputs` to place in that step. OAuth's
`clientId` and `clientSecret` are supplied by `renderSetup`.

Use `<REDIRECT_URI>` (legacy `<CALLBACK_URL>` also works) rather than spelling
a callback: `renderSetup` calls `connectorCallbackPath`, preserving `%3A` and Zoom's plain colon. `<PUBLIC_URL>`
(and legacy `<ocmgr>`) uses the instance's public URL; `<SCOPES>` uses
`setup.auth.scopes`; `<OPTIONAL_SCOPES>` uses `extraAuthorizeParams.optional_scope`.
An `afterConnect` step explains when a connection-specific value becomes
available. Never put credentials or a guessed secret-bearing URL in a descriptor.

`renderSetup` derives `humanSteps` from the guide for older clients. When an
instance app is available, `instanceApp: true` identifies the primary path;
the facts and every derived step remain in `humanSteps`, including copyable values.
`ownApp` always carries the cell's callback, never an OAuth relay URL.
Set `ownApp.customerApp` only when the connector supports a customer app while
an instance app is configured. In that case, put the customer fields in the disclosure.
Resolve their definitions from the rendered `ownApp.inputs`. Top-level `inputs`
describe the default path. Use the URL returned by `connect_connection` for
approval after saving the connection. The callback is a value to register. `mode: token` uses the same numbered
layout for Calendly's personal-token path; `connectLabel` can name its save action.
`ownApp.instance` optionally supplies the shared permission summary, note and disclosure explanation.

After building, inspect both forms without a database:

```sh
OCMGR_PUBLIC_URL=https://datum.example node packages/cli/dist/bin.js connection setup piece:google-sheets
OCMGR_PUBLIC_URL=https://datum.example node packages/cli/dist/bin.js connection setup piece:hubspot --json
```

Check that callbacks use that host, that every named step input exists in the
rendered `inputs` or `ownApp.inputs`, and that neither output contains unresolved placeholders.
The same descriptor is returned by `describe_connector` and
`GET /v1/connectors/{kind}`. Regenerate API artifacts with
`pnpm --filter @ocmgr/web gen:api` and the reference with
`pnpm exec tsx scripts/generate-docs-reference.ts` after changing schemas.

**A new connector's credentials are vault-only.** A setup input may name an
`env:` fallback, and a handful do — `github`, `slack`, `discourse`, `dev`,
`discord`, `meetup`, `stackoverflow`, `vanilla`, `gradual` — but that list is
history rather than a pattern: those are the kinds the Phase 0 sequence in
`AGENTS.md` and the `deploy/.env.example` quickstart drive from a shell, where
exporting a token is the whole point. Everything since stores its credentials
through `packages/vault` and nowhere else, because an instance-wide variable is
one credential for every workspace on the instance, and a self-host `.env` is
the file most likely to be pasted into a support thread. The repo test that
checks `deploy/.env.example` documents every credential only sees inputs that
name an `env`, so a vault-only connector is correctly invisible to it.

Environment fallback is **local-operator only**: terminal commands and stdio
MCP may use it. REST, hosted MCP, webhooks and background workers use stored
vault credentials only by default. An operator of a single-tenant instance may
set `OCMGR_ENV_CREDENTIALS=1` on the API and workers to enable fallback there too.
API and worker startup refuse this flag when more than one workspace exists,
and workspace creation refuses a second workspace while it remains enabled.
`ocmgr doctor` warns about ignored environment credentials and fails when this
flag is enabled with more than one workspace.

Declare an `env:` fallback only when a human will plausibly run that connector
from a terminal before there is a workspace to store anything in.

## Shared GitHub and Discord apps

Self-hosted instances use their own app credentials. Customer-owned apps use
the connection vault. On hosted cells, check the connection grant before
using the shared app, including before returning a cached GitHub token.
The control service verifies the installation and organisation administrator
during GitHub Connect. It issues short-lived installation tokens and handles
shared webhook recovery. Verification reports webhook health as `unknown`
because cells cannot read the app-wide delivery feed. Manual recovery counts
only the requested installation's eligible and skipped failures in `scanned`.

For Discord, control exchanges the installation code and checks the guild
claim on each read. It checks which guild owns a channel before reading its
messages or threads. Thread owners who left the guild may be missing because
control resolves users through guild membership.

Run the grant and broker tests with
`pnpm exec vitest run packages/connectors/{github,discord}/test/instance-app.test.ts`.
They use simulated responses and require no provider credentials.

## Shared checks for awkward data

Every registered connector reads the same awkward records in
`packages/connectors/registry/test/awkward-records.test.ts`: precise times,
impossible dates, blank and literal "NA" values, emoji at a length limit,
repeated rows and different spellings of one instant. A new connector fails the
suite until it has a case.

1. Add `test/awkward-case.ts` to the connector and list it in the suite. A kind
   that reads nothing goes in `EXEMPT` with a reason.
2. Run `pnpm exec vitest run packages/connectors/registry/test/awkward-records.test.ts`.
3. Copy the new case's IDs from the failure into `awkward-ids.json`.

Never change the IDs of an existing case. A changed activity ID or `joined_at`
spelling stores the same record again on the next import.

Read provider values with `providerTimestamp`, `providerText` and `textPrefix`
from `@ocmgr/core`. `test/connector-values.test.ts` lists each reviewed
exception, so a new date conversion or text cut in a connector fails there.

## Provider acceptance checklist

Before describing a connector as Common Room parity, capture redacted sandbox
evidence for complete history, inactive members, all required activity types,
parent/actor attribution, multi-page resume, a terminal checkpoint followed by a
new incremental event, a duplicate webhook, a rate-limit deferral, and an
unauthorized delivery rejected before persistence. Reconcile member and event
counts against source exports and record any permission or plan restrictions.
Gaps against Common Room's coverage remain release gates rather than being
hidden behind a connector's presence in the registry.

## Reviewing dependency locks

Each piece pin names a catalogue-relative `lockfile` beside its mapping. Mappings
for the same package share one lock. Generate review candidates from a host
with npm registry access:

```sh
node scripts/pieces-lock.mjs all
# Or one package, for example:
node scripts/pieces-lock.mjs hubspot
pnpm --filter @ocmgr/connector-catalogue test
pnpm --filter @ocmgr/pieces-host test
```

Review every changed dependency version, resolved HTTPS URL, integrity value and
licence alongside the mapping and samples. Commit the complete generated locks.
The installer checks the root dependency and tarball pin, then runs
`npm ci --ignore-scripts --omit=dev`; a missing or mismatched lock fails before
npm starts. An existing install must carry the same reviewed lock. The installed
tree hash and licence checks remain a second check.

Registry access was unavailable during CF-sjldqqou, so the seven launch
lockfiles needed generation and owner review before an image could be built
with the default policy. Hand-off 28's five (`pieces/zoom`, `calendly`,
`youtube`, `typeform` and `sinks/google-sheets`) were generated by
`scripts/pieces-lock.mjs` and each resolves to the piece alone: the published
bundles declare no dependencies and no install script. No placeholder locks are trusted. For an explicit emergency self-host
install only, `OCMGR_PIECES_UNLOCKED=1 ocmgr pieces install <mapping>` permits a
missing lock and prints a warning. It resolves transitive dependencies afresh;
it does not override a present but invalid lock. Leave this variable unset or
`0` for normal operation. Image preinstallation uses the same fail-closed check.

## Pinned sink pieces

The public [sink mapping reference](https://ocmgr.com/docs/sinks/mappings#pinned-pieces) says which pieces ship in the image. This is the review record behind it.

Every mapping names an exact version, and what makes a version safe to run is a
review: the licence, the integrity digest npm must match on install, and whether
`installPiece` will accept the package at all. The digest lives in the mapping's
own `sink.integrity`, which is what `installPiece` and `locatePiece` check; this
table is the same values where a person reads them, and a test keeps the two in
step. A mapping with no digest is a mapping with no pin, and is refused rather
than installed unpinned. HubSpot is the one row here without a `sink.integrity`
of its own, and deliberately: it is read as well as written, and
`pieces/hubspot.yaml` carries the pin for the single installed copy both
directions use. Launch bundles omit their licence
field, so each carries a reviewed MIT override pointing at the upstream
Activepieces licence, under which `packages/pieces` are MIT and the enterprise
exclusions cover only `packages/ee` and `server/api/src/app/ee`.

| Mapping | Package | Version | Integrity | Licence |
|---|---|---|---|---|
| `hubspot` | `@activepieces/piece-hubspot` | `0.9.0` | `sha512-J1oU+8a2psrfbnH34c9AU6R9ZRqnHcGUaGe2HWJlxWvpVl/GJnSPmV5aaCiSf00TNad0FueR2No7KlYrp65daA==` | MIT |
| `salesforce` | `@activepieces/piece-salesforce` | `0.7.8` | `sha512-GqBR3MH7w7v0mVEMIgYDxAYAoZNfXpTnUeZuubSIZCDuvzG0H2ZCgBQPoFcWXKM+My8u1iQuF6ysIGhrwrJHdA==` | MIT |
| `snowflake` | `@activepieces/piece-snowflake` | `0.3.5` | `sha512-diaSpNzJB9qY5QANW8qBSdvVZHGAiIMlwQl4rgMY8i4BvS47c8a7xv80G1FGWOyaDRBrtZE6qdvWrxH36Mz/hQ==` | MIT |
| `postgres` | `@activepieces/piece-postgres` | `0.3.1` | `sha512-7aEGFA5WP8clpBzSBmstta8qU5C5s5N0RYlw7a72pGbxmfV4ZG8siIhwY97cA3YUkCECVm5taU2ZhhenyeoNpg==` | MIT |
| `s3` | `@activepieces/piece-amazon-s3` | `0.7.0` | `sha512-EJiPcOcAd+CkWkdJuAHuKHAGqnDxR1AZppoDzLdfDcHvCqpnkLo4MZKdPHuUlsrfHzkto48GDnqQJEs3u3kngQ==` | MIT |
| `google-sheets` | `@activepieces/piece-google-sheets` | `0.17.0` | `sha512-E7CEFy6OeLfjcJnmcv1Cy1FWZUCv1HZ5N+Pb1nZty0MyyeJlhHY2kX9KpCkq5O6sBPa7ta6spDi5fU2fZrvU3g==` | MIT |

Three of the five are the newest release of their package. Salesforce is one
behind on purpose: 0.8.0 exists and is dependency-free, and moving onto it is a
review of its actions and request shapes rather than an edit to a string.
Snowflake is one behind because the sandbox refuses 0.3.6: its `open`
dependency reads `/proc/sys/fs/binfmt_misc/WSLInterop` at load, a path outside
the read allow-list, so `describe` fails with `ERR_ACCESS_DENIED` on Linux —
and only on Linux, which is why a laptop run of the live pins test passed it
and the image build did not. The image build is the gate.

**Two of them carry runtime dependencies, and that is allowed.** Postgres
brings `pg-format` (MIT), and Amazon S3 brings `openpgp`, which is LGPL-3.0-or-later and is
therefore named in that mapping's `licence_override.dependencies` with its real
identifier and the reason it is acceptable — a separate library that Datum's
Apache-2.0 code may use, unmodified, used only by a `decrypt-pgp-file` action no
mapping calls, and installed into the piece's private prefix. The licence gate walks every
package the install puts on disk and refuses anything the allow-list does not
cover and no mapping names; `--ignore-scripts` applies to dependencies exactly
as it does to the piece; and the receipt's SHA-256 is over the whole installed
tree, so the pin above (which is the piece's published archive) is not the only
thing watching those bytes. The sandbox isolates each package.

`SinkHeader.integrity` is the digest the code checks and this table is where a
person reads it; `packages/connectors/catalogue/test/sinks-mappings.test.ts`
fails if the two stop agreeing. The image's `preinstall` walks `sinks/` as well
as `pieces/`, so all five packages are in the image and a self-host instance
with no outbound npm access still has the whole write direction.

## Change a Postgres sink

A `piece:postgres` connection pins its host, port (default `5432`) and database.
Create and verify a new connection to change any of those settings. You can
rotate the password or edit table settings on the existing connection.

A `posthog-analytics` connection needs both API keys again when its host
changes. Send the keys with the change, or create a new connection.

## Check warehouse member merges

The BigQuery, Snowflake, PostgreSQL and S3 member mappings support an optional
`mark_merges` setting. It defaults to off to keep existing schemas and JSONL
readers working. Enabling it requires a subscription to `member.merged`.
Use an isolated test sink subscribed to the default member
topics, including `member.merged`, `member.updated` and `member.split`.

For an existing SQL table, add a nullable Boolean column called `merged`
(`MERGED` in Snowflake, type `BOOL` in BigQuery) before opting in. The sink
does not alter existing tables. BigQuery sink verification creates a missing
table with the configured columns. PostgreSQL and Snowflake verification
requires SELECT access and checks column presence. PostgreSQL also checks
that `merged` accepts a Boolean test. S3 needs no table change.

On a verified, enabled test sink, set `SINK` to its ID. Changing the setting
pauses ordinary writes until verification succeeds. Erasure remains enabled.

```sh
ocmgr sink update "$SINK" --config '{"mark_merges":true}' --json
ocmgr sink verify "$SINK" --json
ocmgr sink backfill "$SINK" --preview --json
```

Check the preview before running `ocmgr sink backfill "$SINK" --restart --json`.
The user count includes retired keys still needing a marker. Backfill uses
this sink's delivery history, including possible writes without an acknowledgement.
It can repair missed merges outside the current audience without exporting a
new profile. A new sink has no evidence of copies written by a different sink.

Check that merging two exported members leaves the original IDs in place.
The retired row has `merged = true`, `redacted = false` and null profile fields
and counts. The survivor receives an ordinary update. A split can assign a new
ID, so the flag carries no permanent link to another person. Historical activity
keys stay unchanged. Always exclude redacted rows first. SQL erasures leave
`merged` untouched so they still work if that optional column disappears.

For S3, first take the greatest `delivery_sequence` per member within the sink,
including tombstones. Treat a missing flag as false. After backfill, count
current rows with `WHERE redacted = FALSE AND COALESCE(merged, FALSE) = FALSE`.
The regression in `packages/engine/test/sinks-warehouse-members.test.ts` runs
this lifecycle against a disposable PostgreSQL table.

## Check S3 erasure

Run `OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run packages/engine/test/sinks-s3-erasure.test.ts`
with Docker running. The test inspects gzipped uploads without AWS credentials.
It checks the original keys, tombstones, a same-email control, a partial
failure, membership windows and cleanup across multiple claims.

A member or activity erasure writes a new tombstone, then overwrites earlier
objects for that subject with redacted JSONL. The same rule applies to a
personal organisation on dissolution. The old keys retain their original UTC
partition, event version and delivery sequence. Readers should select the
highest sequence per subject and apply tombstones to downstream copies.

Each possible S3 write retains its delivery receipt beyond the ordinary
90-day pruning window so the worker can reconstruct the key. The nullable
`s3_cleanup` field records progress and any relevant membership windows.
An interrupted cleanup resumes under the erasure delivery's lease.

Allow `s3:PutObject` on existing keys. After a possible write, Datum keeps the
bucket and prefix fixed so a cleanup cannot succeed against a different
destination. Credentials can still rotate. Create a separate connection for
another bucket or prefix and retain the old connection for erasures.

An overwrite only replaces the current object. For versioned buckets,
set [noncurrent version expiration](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html)
according to the owner's retention policy. Review old prefixes, previously
pruned delivery addresses and erasures completed before this change separately.
The worker does not list the bucket or replay completed erasures.

## Check the HubSpot integration

```sh
pnpm test -- hubspot crm pieces
pnpm typecheck
pnpm lint
```

A customer-account pilot should verify granted scopes, actual internal property names, source metadata and webhook subscriptions before claiming full enrichment coverage.
