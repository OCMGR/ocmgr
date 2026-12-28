---
name: connect-sources
description: Connect a source to a running Datum instance — a GitHub organisation, a Slack workspace (Web API or export ZIP), a Discourse forum, or a CSV export from Common Room or another tool — and verify each one. Use when the user wants to add, connect, import or ingest a source, or asks why matching is poor.
---

# Connect a source

Read `get_setup_status` (CLI: `$CF setup status --json`) before and after each
source. Use `create_connection`, relay `connect_connection`'s human step when
needed, then call `verify_connection` and require `ok:true` before ingesting.
Call `run_backfill` to queue the import, then read `get_setup_status` for its last
run. If it returns `no_worker`, run `ocmgr ingest <id> --wait --json` at a terminal
or start the worker. `ocmgr ingest <id> --enqueue --json` uses the same queue path.
Its result is recorded, so setup status shows the last check and import.
Hosted agents cannot mint API keys: direct the owner to Settings → API keys or
`ocmgr apikey create` at a terminal. Local stdio permits API-key administration
only with `OCMGR_MCP_WRITE=1`.

For an OAuth provider, run `connection setup <kind> --json`, register the exact
`/connect/<kind>/callback` URI in the customer's own provider app, then create
the connection with `--secret-file /private/path/credentials.json` containing
`clientId` and `clientSecret` (see the secrets section below).
Run `connection connect <id> --json` and relay its `human_url`/`what_to_say` to
the workspace owner. The human opens it in their signed-in browser. Follow with
`connection verify <id> --json`; only ingest when `ok` is true. A `needs_reauth`
status means repeat that human step. `connect <kind>` also works when exactly one
connection of that connector exists. `connection show <id> --json` exposes only
credential names and OAuth scope/expiry/status. A dry run never refreshes tokens;
run normal verification first when it reports that a refresh is needed.

A Datum instance with no connections holds nothing. Each source below is:
credential → connection → **`connection verify`** → ingest. The verify step is
not optional — it is the only thing that distinguishes "configured" from
"working", and it is cheap.

Throughout, `CF` is however you reach the CLI:

- compose: `docker compose -f deploy/docker-compose.yml exec -T app ocmgr`
- over SSH: `ssh <target> 'cd /opt/ocmgr && sudo docker compose -f deploy/docker-compose.yml exec -T app ocmgr'`
- a checkout: `node packages/cli/dist/bin.js`

Every command takes `--json`. Use it and parse the result rather than reading
the text.

The owner can also use **Sources → Connect a source** in the signed-in browser.
`list_connectors` (`connection kinds --json`) supplies the five catalogue groups;
`describe_connector` (`connection setup <kind> --json`) supplies exactly the same
inputs and numbered human steps as the setup screen. Secret fields are submitted
once into the vault and never read back. For OAuth, **Connect** opens the
provider approval and the setup screen waits for authorization; finish with
**Verify**, and require `ok:true` before ingesting. A Sources row opens the
verification facts and separate authorization, API access, historical import and
webhook-processing results. Webhook sources also expose the intake log.

Read `$CF connection list --json` to distinguish configured sources from fragment
provenance: `internal:true` rows remain readable but are hidden in Sources. Do not
verify or ingest them as connectors; `get_setup_status` marks the same rows
`internal:true` with nothing missing. An enrichment credential row exposes
`provider` and summarizes its matching provenance connection in `lastRun` and
`identityCount`; no `lastRun` and zero identities means nothing enriched yet.
The browser uses the provider label without renaming the stored connection.

For webhook setup, first run `$CF connection kinds --json` and check the kind's
`webhook` boolean. Only when true, run `$CF connection webhook <id> --json`
(MCP: `prepare_connection_webhook`, REST: `POST /v1/connections/{id}/webhook`
with `{}`). Check `status`, `transport`, `url` and `hint` before registering the
URL with the provider. Verify delivery with `$CF inbound list --connection <id> --json`.
The Sources row menu and detail panel use this same preparation action and offer a
copy control; polling-only and credential-only kinds have no item.
For older Calendly and Typeform sources, this explicit preparation also fills
missing OCMGR-generated URL and signing secrets in the vault. Existing secrets,
provider credentials and verification are preserved. A dry run previews the
repair without creating values. The pieces worker registers the signed
subscription on its next poll; preparing a URL alone does not prove delivery.

To replace a prepared gateway's delivery credential, run
`$CF connection webhook <id> --rotate-delivery-token --json` (MCP and REST:
`rotateDeliveryToken: true`; `--dry-run` previews). The server generates the
replacement and never returns it. The provider URL, receiver secret, OAuth grant
and verification are unchanged, so the provider needs no update. Treat the old
credential as revoked only on `status: ready` with
`deliveryTokenRotation: complete`. `deliveryTokenRotation: pending` means both
credentials are still accepted: run the command again, which finishes the same
rotation. Connection health reports it as `gateway_rotation_pending`, then
`gateway_rotation_overdue` after 24 hours, when both are still accepted. If the
route changed, the command without the flag re-provisions it and finishes the
rotation, resetting retry rules.

## Typeform setup discovery

Authorize a `piece:typeform` connection before choosing its form. Then inspect
forms and email questions through the same discovery surface as the browser:

```sh
$CF connection discover <connection-id> --page 1 --json
$CF connection discover <connection-id> --resource-id <form-id> --json
```

Check `details.forms` and `details.form.emailQuestions`, then set `form_id` and
optionally `email_field_ref` with `connection update`. MCP uses
`list_discovered_targets` with `page` and `resource_id`; REST uses those query
parameters on `GET /v1/connections/{id}/discover`. Discovery reads structure only,
not responses. Verify before importing. Single-form mode is the default.

For all accessible forms, create a new connection with `form_mode: "all"` and
omit single-form fields. Set `form_overrides` to a form-ID-keyed object of
explicit `email_field_ref` and/or `identity_field` choices; unnamed forms stay
anonymous. The mode is immutable. Discovery is bounded to 1,000 forms and
reconciles per-form webhooks incrementally, including newly accessible forms.
History requires an explicit backfill. A new source has separate history:
disabling an overlapping source prevents future overlap but does not erase its
rows or prevent a duplicate historical import. Do not claim live coverage until
discovery/subscriptions and a submitted test response have been verified.

## Native community platforms

Eight community platforms have native connectors. They share one shape, so the
sequence below is the same for all of them — only the `--kind` and the config
differ. Every one stores its credentials in the vault via `--secret`, never in
`--config`.

```sh
$CF connection setup <kind> --json          # inputs and the human steps to relay
$CF connection create --kind <kind> --config '<json>' --secret <name>=<value> --json
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
$CF members search --source <kind> --json
```

Check `create` returned an id and `verify` returned `ok:true` before ingesting.
If `verify` fails, relay its hint and stop this source.

| Kind | `--config` | `--secret` |
|---|---|---|
| `vanilla` | `{"baseUrl":"https://community.example.com"}`; add `"trustEmailConfirmed":true` only if the forum requires email confirmation (below) | `apiToken`, optional `webhookSecret` |
| `bevy` | `{"baseUrl":"https://chapters.example.com"}` | `apiKey`, optional `webhookSecret` |
| `gainsight-cc` | `{"baseUrl":"https://community.example.com","region":"eu-west-1"}` | `clientId`, `clientSecret`, optional `webhookUsername`+`webhookSecret` |
| `gradual` | `{"baseUrl":"https://community.example.com"}` | `clientId`, `clientSecret`, optional `webhookSecret` |
| `bettermode` | `{"networkId":"<id>","region":"us"}` | `clientId`, `clientSecret`, optional `signingSecret` |
| `circle` | `{"monthlyRequestBudget":1000}` | `token` |
| `flarum` | `{"baseUrl":"https://forum.example.com","version":"1.8","userId":"<id>"}` | `token` |
| `verint` | `{"baseUrl":"https://community.example.com","version":"13"}` | `apiKey`, `apiUsername` |

**Circle course results are optional.** Keep the ordinary Admin-token setup unless
requested. Headless course access requires a separately approved `headlessAuthToken`
in the connection vault, one fixed admin `headlessMemberId`, and explicit `courseIds`
(up to 25). The token can impersonate members, but Datum uses only that one admin;
its presence snapshot is excluded. Results are latest account snapshots, not
completion history, and never include grades/answers. Update an existing connection
through the normal update surface, verify, then restart import after selection changes.
Do not create a Headless token until the user has approved that broader access.

**Circle chat is optional and per space.** It uses the same `headlessAuthToken` and
fixed admin. Set `chatAccessCheck: {"spaceId":"<id>","roomUuid":"<uuid>"}` and
verify; add `threadId` from that room if room binding fields are absent.
`unsupported` or `mismatch` prevents collection. Then set `chatEnabled: true` and
restart the import. It imports message IDs, sending times, author account IDs and
reply relationships from this one space, never text, attachments, direct messages
or private inboxes, and reply coverage can be partial. Set `chatEnabled: false`
before or with removing `chatAccessCheck`; imported history stays.

**Circle attendance is optional and per event.** Import members first, then use
`connection discover <id> --resource-id attendance-events --page 1 --json` or the
source screen's event picker. Save the chosen `attendanceEvents` event/space pairs
through the ordinary connection update surface, with `headlessMemberId` set to the
fixed admin member ID used to configure the workflow. Prepare the webhook and
configure one Circle **Attended live event** workflow per selected event. Have that
admin run Circle's **Test webhook** before saving the action; Datum acknowledges
this setup probe without importing anything and refuses it from anyone else, and it
needs no Headless token. Enabling live delivery requires the user's approval. Read confirmations with
`attendance list --connection <id> --event <event-id> --json` (MCP:
`list_event_attendance`, REST: `GET /v1/event-attendance`). Follow `nextCursor`
with `--cursor` to read every page. `observedAt` is the original receipt time;
`occurredAt` is null. These confirmations are neither contribution activity nor a
complete historical roster, and the ordinary member export does not include them.
Use `attendance list --member <member-id> --json` for observations across the
member's current accounts and events. For complete CSV/JSON output, use
`attendance export --member <member-id> --format csv --out attendance.csv --json`
(MCP: `export_event_attendance`, REST: `GET /v1/export/event-attendance`, both
admin-only). Every page rechecks current merges, splits and erasure; concurrent
changes can affect later pages. This uses retained Datum facts, not provider reads.
If a delivery reports an unknown account, import members and replay that receipt.

**Vanilla addresses are unverified by default.** Vanilla reports
`emailConfirmed: 1` for everybody when its own email confirmation is switched
off, so Datum does not take it as proof unless the connection says
`"trustEmailConfirmed": true`. Ask the human whether their forum makes people
confirm their address (Dashboard → Registration). Only if it does, set it; an
unverified address still matches, it just goes to review instead of linking on
its own.

Three things worth relaying to the human before they start.

**Whether it syncs on its own differs by source, so say which one this is.**
`"enabled"` in `--config` decides, and the default is not the same everywhere:

| Sync on its own once created | Sources |
|---|---|
| Yes, every 15 minutes | `vanilla`, `gainsight-cc`, `gradual` |
| No, until `"enabled": true` | `bevy` (15 min), `circle`, `flarum`, `verint` (daily) |
| Never — `ingest` and webhooks only | `bettermode` |

The first row starts calling the vendor as soon as the connection exists, which
costs quota the human has not been asked about — tell them before creating one.
The second row still ingests and still receives webhooks without `enabled`; it
just does not schedule itself. Bevy stays off until its tenant endpoint contract
is validated.

**Circle needs a request budget.** `monthlyRequestBudget` is required and has no
default, because Circle bills API calls. It is a positive integer below the
community's remaining allowance; sync reserves 10% headroom. It is not a hard
billing cap, so check the vendor's usage page and overage controls first.
Creation discovers and pins `communityId` from the Admin v2 token with one
additional request before checkpoint accounting begins. An explicit
`communityId` remains an override: verification refuses a token for another
community. Never ask the person to copy an ID from an API explorer.

**Changing the community means a new connection, not an edit.** Each connector
pins the config keys that name its population — `baseUrl`, `communityId`,
`networkId` and friends — and `connection update` refuses to change them.
Account IDs and checkpoints belong to one community; pointing an existing
connection at another one would apply the first community's cursor to the
second. Create a second connection instead.

## Native DEV, Stack Overflow, Meetup and Discord

### Stack Overflow

Run `$CF connection setup stackoverflow --json` and relay its human steps. The application key is optional; without one the public API has a lower daily quota.

```sh
$CF connection create --kind stackoverflow --config '{"tags":["typescript"]}' --json
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
$CF members search --source stackoverflow --json
```

Check create returned an id and verify returned `ok:true` before ingest. If verify fails, relay its hint and stop this source. After ingest, check the source-filtered member result and any warnings.

### DEV

Run `$CF connection setup dev --json` and relay its human steps. Generate the key at DEV settings → Extensions, and use an organization username as the population.

```sh
$CF connection create --kind dev --config '{"organization":"my-org"}' --json
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
$CF members search --source dev --json
```

Check create returned an id and verify returned `ok:true` before ingest. If verify fails, relay its hint and stop this source. After ingest, check the source-filtered member result and any warnings.

### Discord

Run `$CF connection setup discord --json` and relay its human steps. Enable Server Members Intent and grant View Channels/Read Message History; do not enable Message Content Intent. Messages contribute timestamps and channel metadata only.

```sh
$CF connection create --kind discord --config '{"guildId":"123456789012345678"}' --json
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
$CF members search --source discord --json
```

Check create returned an id and verify returned `ok:true` before ingest. If verify fails, relay its hint and stop this source. After ingest, check the source-filtered member result and any warnings.

### Meetup

Run `$CF connection setup meetup --json` and relay its human steps. Meetup needs approved OAuth/Pro access. Use the OAuth flow or a pasted access token; fake-server validation has not proved live API access.

```sh
$CF connection create --kind meetup --config '{"urlname":"my-group"}' --json
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
$CF members search --source meetup --json
```

Check create returned an id and verify returned `ok:true` before ingest. If verify fails, relay its hint and stop this source. After ingest, check the source-filtered member result and any warnings.

## First: which workspace?

```sh
$CF doctor --json
```

**Check**: `"ok": true`. If `env` fails on `OCMGR_WORKSPACE`, create or
choose a workspace before going further — a connection belongs to exactly one.

## Secrets: where they go, and where they do not

Credentials are encrypted per connection. Use `--secret-file /private/path/credentials.json` with an owner-only JSON file outside the repository, or `--secret-file -` with JSON piped from a secret manager. These flags work on create and update; check `connection show <id> --json` for names only, then `connection verify <id> --json` for `ok:true`. Do not combine file input with `--secret` or `--credentials`; both older forms expose values in argv and potentially shell history. For Compose, redirect the host file into `docker compose … exec -T app ocmgr connection update <id> --secret-file - --json`. Environment variables remain a supported fallback. Never put a credential in `--config`. On the compose stack, an environment fallback belongs in `deploy/.env`, followed by `docker compose … up -d` to pick it up.

To remove one stored input, run `$CF connection update <id> --credentials '{"webhookSecret":null}' --dry-run --json`, inspect the resulting names, then repeat without `--dry-run`. Check `$CF connection show <id> --json` no longer lists that input, then run `$CF connection verify <id> --json`. REST/MCP use the same nullable `credentials` patch on `update_connection`; create refuses null. Other credentials and ingestion history stay intact. Removal does not revoke a provider token and may restore an environment fallback: remove the fallback and revoke leaked tokens at the provider when required.

Never echo a token back to the user, never write one into a file in the
repository, and never put one in a commit message.


## Create GitHub or Slack apps for the customer

Use this path when the owner wants Datum to configure their own app. Run
`$CF doctor --json` first; vault, sign-in and the public HTTPS URL must work.
Do not reuse sign-in client IDs or the `/auth/callback/` routes.

GitHub:

```sh
$CF connection create --kind github --config '{"org":"<org>"}' --json
$CF connection connect <connection-id> --json
```

Check create returned an id; relay connect's `human_url` and `what_to_say`.
The owner opens that URL in their signed-in browser, creates **Datum for <org>**
and installs it. Then:

```sh
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
```

Check `ok:true` and `details.auth:"app"` before ingest. If installation is missing,
send the owner back to their app's installation screen, then verify again.

Slack: relay <https://api.slack.com/apps> → **Your App Configuration Tokens**.
The owner generates the temporary token for the target Slack workspace and stores
it as `configToken` in the owner-only JSON file below, outside the repository.

```sh
$CF connection create --kind slack --config '{"history":false}' --secret-file - --json < /private/path/slack-credentials.json
$CF connection connect <connection-id> --json
```

Check create returned an id. Relay the signed-in browser link; the owner confirms
app creation and then approves Slack installation. Datum stores the signing secret
before enabling Events API subscriptions and removes the configuration token.

```sh
$CF connection verify <connection-id> --json
$CF ingest <connection-id> --json
```

Check `ok:true`, `details.auth:"manifest"`, `details.emailScope:true` and
`details.manifestStale:false`. For a stale manifest, obtain a fresh configuration
token, update the protected JSON file, then run `$CF connection update <id> --secret-file - --json < /private/path/slack-credentials.json`,
`$CF connection connect <id> --json`, relay the approval link and verify again.
Never echo the secret or include it in logs or a commit.

Native signed webhooks commit data before acknowledgment. A worker handles
post-ingest work when available; otherwise run `$CF match --json` and
`$CF profiles rebuild --json`, then check `$CF stats --json`. The manual
PAT and bot-token instructions below remain supported.

## GitHub with an existing PAT

```sh
$CF connection setup github --json
```

**Check**: the output has `inputs`, `humanSteps` and `verify`. `humanSteps[0]`
is `{human_url, what_to_say}` — give the user the applicable URL and, verbatim, what to do there. For the existing-token path, use the token page with scopes pre-filled.

The scopes matter: `read:org`, `read:user`, `user:email`, `public_repo` (add
`repo` for private repositories). Without `read:user` the run still works but
reads no profile email addresses, which is most of what makes GitHub identities
link to anything.

Add the token, then:

```sh
$CF connection create --kind github --config '{"org":"<org login>"}' --json
```

**Check**: JSON with an `id`, and `missingCredentials` is `[]`. If it lists
`GITHUB_TOKEN`, the variable did not reach the container — on compose, that is
`deploy/.env` plus `up -d`.

```sh
$CF connection verify <id> --json
```

**Check**: `"ok": true`. The result names who the token belongs to and the
remaining rate limit. A failure here is a scope or an org name, and the message
says which.

```sh
$CF ingest <id> --json
```

**Check**: a page count and non-zero items. Large orgs page; `ingest` resumes
from the stored cursor, so run it again if it stops.

## Slack

**There are two Slack connectors and the difference decides whether matching
works.** Read this before choosing.

| | `slack-export` | `slack` (Web API) |
|---|---|---|
| Credential | none — a ZIP path | `SLACK_BOT_TOKEN` |
| History | all of it, any plan, including channels a bot never joined | only what the bot can see, opt-in |
| **Email addresses** | **none at all** | yes, via `users:read.email` |

A standard Slack export carries no `profile.email` for anyone — 0 of 3,518 users
across three real communities. Since the deterministic tier of the matcher is
mostly verified email, an **export-only workspace has no deterministic tier**:
every duplicate account lands in the review queue for a human. If a user says
matching is bad on a Slack-only install, this is the reason, and the fix is to
add the API connector, not to change the matcher's weights.

**Run both.** The export brings the years of history; the API brings the
addresses that link that history to GitHub.

### The Web API connector

```sh
$CF connection setup slack --json
```

For a customer-managed bot, use the Slack apps link and the rendered manifest
in `ownApp.steps`. Ask the user to create an app **from the manifest**, install it to the
workspace, and copy the `xoxb-…` Bot User OAuth Token. The manifest is what
requests `users:read.email`; an app built by clicking scopes usually misses it.

Put it in `SLACK_BOT_TOKEN`, then:

```sh
$CF connection create --kind slack --config '{"history": false}' --json
$CF connection verify <id> --json
```

**Check**: `"ok": true` **and** `details.emailScope` is `true`. If it is `false`
the connector will read no addresses at all — the scope was dropped during
install. The verify still reports `ok: true`, because a workspace can
legitimately run without addresses, but say it out loud: reinstall the app from
the manifest to fix it.

For a bot token with `history` on and automatic joining off, also check
`details.historyUnreadable`. An empty list confirms membership in the selected
public channels. A null result means membership was not checked. A
channel named there is one the app is not in: Slack refuses its history, and
polls read nothing from it while still reporting success. Ask the human to
invite the app to that channel, or run the `joinChannels` command the message
prints, then verify again.

`details.emailSeenOnProbe` is the corroboration, not the verdict: it is whether
one of the first ten *people* in the member list came back with an address. It
is `null` when those ten were all bots or app users, which is a workspace whose
list starts with them, not a problem.

The message ends with the command that pins this connection to the workspace the
token belongs to. Run it as printed — it carries the connection id and the `T…`
the token reported:

```sh
$CF connection update <id> --config '{"teamId":"T0123456"}' --json
```

**Check**: `details.teamIdMatches` is `true` on the next `connection verify`.
Without it, an app installed in two workspaces signs both their Events API
deliveries with the same secret and neither can be refused, and Slack Connect
members from other workspaces get their addresses treated as verified here.

Scheduled polling is off by default. Switch it on when the Tightknit companion
is on (its site posts have no webhook), or when the user wants message history
without the Events API — `details.polling.recommended` is `true` and the verify
message ends with this command in the first case:

```sh
$CF connection update <id> --config '{"enabled":true}' --json
$CF connection verify <id> --json
```

**Check**: `details.polling.enabled` is `true`. Each poll after the first walk
reads only what is new (`https://ocmgr.com/docs/sources/coverage`, "Slack polling").

### The export

For a browser import, use **Sources → Connect a source → Slack export**, choose
**Slack export ZIP**, then **Import ZIP**. For an existing connection use
**Upload another ZIP**. The browser sends bounded batches of people and public-channel
history; the server discards message text before retaining intake data. Check the
connection's intake log and imported activity after the worker processes the batches.
Oversized batches split automatically; an individually oversized record is refused.
If `get_setup_status` warns that Slack export batches could not be stored, a replay
will be refused: ask the person to upload the same ZIP again, then check that the
warning has gone.

The same batch intake is available with:

```sh
$CF connection create --kind slack-export --config '{"browserUpload":true}' --json
$CF slack-export import <id> --batch <batch.json> --json
$CF inbound list --connection <id> --json
```

MCP: `import_slack_export`; REST: `POST /v1/connections/{id}/slack-export`.
Use the documented batch shape in the Slack export guide. These are historical
imports, so they do not trigger live activity routing. The file-path flow below
remains available for terminal and self-hosted imports.

Ask the user to export at <https://slack.com/services/export> and give you the
path to the ZIP. It must be readable from **inside the container**, and inside
the workspace import directory (`OCMGR_IMPORT_DIR/<workspaceId>`, `/data/imports/<workspaceId>` by default): a
backfill queued from the web UI, REST or MCP refuses a path outside it. On the
compose stack, replace `<workspaceId>` with the target workspace UUID and copy it in first:

```sh
docker compose -f deploy/docker-compose.yml exec -T app mkdir -p /data/imports/<workspaceId>
docker compose -f deploy/docker-compose.yml cp <local.zip> app:/data/imports/<workspaceId>/slack-export.zip
docker compose -f deploy/docker-compose.yml exec -T app ls -l /data/imports/<workspaceId>/slack-export.zip
```

**Check**: `ls` lists the file at the size you copied. `connection create` takes
the path on trust, so a `cp` that silently went nowhere becomes a confusing
`verify` failure two steps later.

```sh
$CF connection create --kind slack-export --config '{"path":"/data/imports/<workspaceId>/slack-export.zip"}' --json
$CF connection verify <id> --json
```

**Check**: `"ok": true`. The connector warns when no user in the archive carries
an address — that is the expected result, not a fault.

```sh
$CF ingest <id> --json
```

**Check**: the report's `connectorStats.users` is greater than 0.

## Discourse

The forum. Worth doing early on any workspace with a Slack export, because it is
the one source that can link a member to their GitHub identity **with no email
address at all**: Discourse records which login provider somebody signed in
with, so a "Sign in with GitHub" member carries the GitHub account as a fact
rather than a guess.

```sh
$CF connection setup discourse --json
```

**Check**: the descriptor's `humanSteps` carry the forum URL to open. Give the
user the URL and the words and **wait** — this is a vendor click, and the key
level it asks for is the whole difference between a useful connection and a
useless one:

> Admin → Advanced → API keys → "Add API key" (older forums: Admin → API →
> Keys → "New API Key"). Description `ocmgr`, **User level "All users"**, Scope
> "Global" (or Granular with read access to Users, Topics and Posts, which
> cannot read badges). If the form has **Expires**, it starts at six months:
> choose "Never", or replace the key before that date. Copy the key.

Then, in `deploy/.env` — both lines, because a Discourse key *impersonates* the
account named beside it and a key with no username reads as the anonymous user:

```
DISCOURSE_API_KEY=<the key>
DISCOURSE_API_USERNAME=system
```

`docker compose -f deploy/docker-compose.yml up -d` to pick them up, then:

```sh
$CF connection create --kind discourse --config '{"baseUrl":"https://forum.example.com"}' --json
$CF connection verify <id> --json
```

**Check**: `"ok": true`, and then read three fields before going further.

- `details.adminApi` — `false` means the key is not "All Users", or the username
  it acts as is not staff. The connection still works and still reads topics and
  posts, but it reads **no member list, no email addresses and no linked login
  accounts**, which removes every automatic link between this forum and your
  other sources. Go back to the vendor step; do not ingest and then wonder why
  nothing matched.
- `details.emailAccess` — `false` with `adminApi: true` means the key can list
  users but not read their addresses. Same fix, same reason.
- `details.emailSeenOnProbe` — the weaker corroboration beside it, and `null`
  rather than `false` when the probe found nobody to ask. An empty page is no
  evidence either way; do not report it as a failure.

`verify` stays `ok: true` in all three cases, because a forum-only workspace is
a legitimate thing to run. The message is what shouts.

```sh
$CF ingest <id> --json
```

**Check**: `identitiesCreated` and `activityEvents` are greater than 0, and
`done` is `true`. The connector reads one request per member for profiles and
one more for linked accounts, so a large forum takes a while; `--pages N` stops
it early if you want to see the shape first. Both of those extra reads are on by
default and can be turned off in the config (`profiles`, `linkedAccounts`) — but
they are where the cross-references are, so turning them off is a decision to
match less well.

## CSV

For an export from Common Room, Orbit or a spreadsheet. Read the mapping
catalogue first:

```sh
$CF connection setup csv --json
```

**Check**: the descriptor names the available mappings. `commonroom-export` is a
directory of `contacts.csv` / `activities.csv` / `organizations.csv`;
`commonroom-upload` is the single-file upload template.

Copy the file or directory into the container's workspace import directory
(`OCMGR_IMPORT_DIR/<workspaceId>`, `/data/imports/<workspaceId>` by default — a backfill queued from the web
UI, REST or MCP refuses a path outside it), then:

```sh
docker compose -f deploy/docker-compose.yml exec -T app mkdir -p /data/imports/<workspaceId>
docker compose -f deploy/docker-compose.yml cp <local dir> app:/data/imports/<workspaceId>/commonroom
docker compose -f deploy/docker-compose.yml exec -T app ls -l /data/imports/<workspaceId>/commonroom
```

**Check**: the files you copied are listed. Then:

```sh
$CF connection create --kind csv --config '{"path":"/data/imports/<workspaceId>/commonroom","mapping":"commonroom-export"}' --json
$CF connection verify <id> --json
```

**Check**: `"ok": true`, and the result reports the columns it recognised. A
column it does not recognise is reported rather than silently dropped.

```sh
$CF ingest <id> --dry-run --json
```

**Check**: run the dry run first, always. It does the real work in a transaction
that is rolled back, so the counts are real and nothing is written. Show the
user the counts before the real run.

CSV **never auto-merges** except on an exact verified email. A messy export
produces review-queue items, not merged people, and that is the design — say so
if the user expects it to just merge everything.

## After connecting anything

Four commands, and each one has its own check — ADR 0019: a step is a command
followed by the command that proves it worked. **Stop at the first check that
fails**; running the next one on top of a stage that did not happen produces a
graph nobody can explain afterwards.

```sh
$CF avatars hash --json
```

**Check**: `hashed` is greater than 0, or `candidates` is 0 (a source with no
avatar URLs is a legitimate zero), or `placeholders`, `unavailable` and
`undecodable` account for every candidate — default art, a dead URL and an
image that would not decode are answers, not faults. This has to
come **before** `match`: `avatar_band` is a blocking key, so a hash written
after a match run is not seen until the next one.

```sh
$CF match --all --json
```

**Check**: `links.total` is greater than 0, or `review.created` is. Both at zero after
ingesting two sources means the sources share nothing the matcher can use — on
a Slack-export-only workspace that is expected (no email addresses at all), and
you should say so rather than adjusting anything.

```sh
$CF profiles rebuild --json
```

**Check**: `members` is greater than 0. This is what makes the merges visible to
every read surface; a search that returns stale names is this step not having
run.

```sh
$CF stats --json
```

**Check**: `stats` shows identities, members and links, and the numbers are
consistent with the three steps above. Then the queue:

```sh
$CF review list --status open --limit 10 --json
```

**Check**: items with scores and evidence. Nothing here is destructive — a merge
is a link and "not the same" is a revocable assertion — so the user can work
through it without risk. `$CF review export-html --out review-queue.html --force` gives
them a keyboard-driven page to do it in (`--force` replaces the page an earlier
run wrote; without it an existing file is refused, exit 2).

## Optional — a second opinion, measured before it is believed

Judgment and tone use the operator's `TYPESAFE_API_KEY`, not a source connection.
Do not ask customers for a provider key or create a `judgment` connection. The
operator evaluates a representative workspace before enabling the service and
after model changes. Shadow judgments never change a match.

```sh
$CF workspace settings show --json
$CF usage --json
```

**Check**: `judgmentEnabled` is the customer opt-out; `judgment.hasKey` reports
instance availability without exposing a secret. The allowance is operator
configuration (default 20000 per month per purpose), not a customer setting.
When an owner requests a processing opt-out:

```sh
$CF workspace settings set --no-judgment-enabled --json
$CF workspace settings show --json
```

**Check**: `judgmentEnabled` is false. Both purposes now send nothing. Resume
only when requested with `--judgment-enabled`; verify the same field is true.
The instance key must also be present and its allowance positive to send data.
The operator runs `$CF judgment eval --limit 300 --json` against labelled pairs;
read its calibration table, not fake-provider numbers, before relying on it.
The assist and veto gates remain unbuilt. See `https://ocmgr.com/docs/members/matching-rules` for the field
list and `https://ocmgr.com/docs/activity/tone-settings` for transient message-body processing.

## Last — one card in a channel

An instance nobody sees is an instance nobody keeps. Routing is the only thing
in Datum that writes where a customer's colleagues can look, and it needs
the `slack` connector: a `slack-export` connection is a ZIP path with no token,
so a rule pointed at one is refused rather than created and left silently
broken.

```sh
$CF connection verify <slack-connection-id> --json | jq .details.chatWrite
```

**Check**: `true`. `false` means the app was installed without `chat:write` —
reinstall it from `deploy/slack-manifest.yaml`; no rule can be enabled until it
is.

```sh
$CF connection discover <slack-connection-id> --json      # channels, with ids
$CF routing rule create "New GitHub issues → #community" \
  --source github --connection <slack-connection-id> --channel C0123456 --json
$CF routing test <rule-id> --json
```

**Check**: the test posts one message into that channel and the user can see it.
Then the real thing:

```sh
$CF routing deliveries --limit 10 --json
```

**Check**: rows with `status` `sent`. A `skipped` row is the useful failure —
`missing_scope`, `channel_not_found`, `not_in_channel` are not retried, because
six attempts ending in "ratelimited" is not a diagnosis; the reason is on the
row. `not_in_channel` means inviting the bot to the channel, which is a human
step: `/invite @ocmgr`.

A rule can also watch a **segment** instead of a source, and post the member
card when somebody enters or leaves it (ADR 0036):

```sh
$CF routing rule create "Champions → #community" \
  --segment <segment-id-or-name> --connection <slack-connection-id> --channel C0123456 --json
$CF routing rule list --json
```

**Check**: the new rule has no `source`, `eventTypes` of `segment.entered` and
`segment.left`, and a `segment` naming the one you asked for. Its deliveries
appear in `routing deliveries` within a minute of somebody moving.

Two things to say to the user rather than let them discover: a card carries
titles and metadata and **never message text** (ADR 0007), so no email address
and nothing anybody said reaches a channel; and rules default to `not_team:
true`, because a channel that also relays your own colleagues is one people mute
within a week.

### Put the CSV import in a segment

After the CSV connection has verified and its ingest has completed, add its
members explicitly, then read the segment back:

```sh
ocmgr segments add SEGMENT_ID --connection CSV_CONNECTION_ID --json
ocmgr segments status SEGMENT_ID --json
```

This is `add_to_segment` with `connection_id` over MCP, or
`POST /v1/segments/{id}/members` with that field over REST. The connection must
be CSV and belong to this workspace. The selected import is capped at 10,000;
for larger imports use batches of at most 500 member IDs with `segments add`.
This is hand-added membership, so changing the segment's filter keeps it.


## Luma calendars

Run `ocmgr connection setup luma --json`; explain that Luma Plus is required.
Create a `luma` connection with `trustEmails: false` and an optional `since` ISO
date. Have the owner enter `apiKey` in the source setup form (vault only; never
print it). Run `ocmgr connection verify <id> --json`, then
`ocmgr ingest <id> --json` and `ocmgr members search --source luma --json`.
Verify reports calendar and email-trust policy. Explain that unverified
registrants may remain separate or require review. Attendance based on a join
link is a proxy. Events are queryable through `analytics.events`; automatic
polling defaults to every 30 minutes. Live acceptance on 2026-10-31 covered
calendar verification, registration, physical check-in, online join attendance,
signed cancellations, repeat backfill and durable replay. Refunds, large
pagination and failure injection remain simulated tests.
Do not promise complete re-registration history: Luma can reuse a guest's
original registered_at after cancellation, which Datum deduplicates. Activity
history is not the current guest roster (CF-prfohysb). Read current state with
`ocmgr connection discover <id> --resource-id <luma-event-id> --json`, then
`--cursor '<nextCursor>'` for each further page until the cursor is null.
For a smaller read, use a request-only page size:

```sh
$CF connection discover <id> --resource-id <luma-event-id> --page-size 25 --json
$CF connection discover <id> --resource-id <luma-event-id> --page-size 25 --cursor '<nextCursor>' --json
```

`--page-size` accepts 1–100 and applies only to Luma event rosters. Omitting it
uses the source's configured page size. Keep the same size for subsequent
cursor pages; restart from page one if changing it. It never changes the source
configuration or an import checkpoint. The browser's **Rows per page** control
has the same request-only behavior and clears the old cursor when changed.
The REST discovery route takes `resource_id`, `cursor` and optional `page_size`;
MCP uses `list_discovered_targets` with those fields plus `connection_id`.
Other connectors refuse `page_size` instead of silently ignoring it.
`details.roster.observedAt` is the read time, not a registration occurrence.
Statuses and original registration/check-in/join times come directly from Luma;
profile fields and unanswered invitations are omitted. Empty pages may still
have a cursor. Pages are not atomic; restart when the guest list changes.
Only this connection's managed calendar events are allowed. This read writes
no activity, profiles or roster table; it cannot reconstruct missing history.

For optional Luma webhooks, enter the provider-issued signing secret in the source’s
Settings → Live delivery (optional) → Webhook signing secret and press Save signing secret.
Blank credential fields keep their stored values. The equivalent terminal flow is
`ocmgr connection update <id> --secret-file /private/path/luma-webhook.json --json`
(the private JSON file contains only the `webhookSecret` property), then run
`ocmgr connection webhook <id> --json` and follow its returned human
steps. Verify delivery with `ocmgr inbound list --connection <id> --json`.
Luma signs the raw body and timestamp with HMAC-SHA256; the endpoint refuses
unsigned or stale deliveries. Polling remains enabled as the recovery path.
A refund is not itself a cancellation: Datum records cancellation only when
Luma reports the guest as declined. Financial fields are not retained.
An event.updated delivery fetches current event metadata because its snapshot
can be stale. API failures retry; a deleted event supplies no update. Replay
also fetches current metadata and cannot clear a known cancellation.


## Tightknit beside Slack

Use the existing `slack` connection; never create a second connector kind.
After its Slack member ingest, enable the companion through source setup, or
at a terminal with the nested key (the setup input is named `tightknit.enabled`,
but a dotted name is a path, not a key; `{"tightknit.enabled":true}` is refused
with a `USAGE` error naming the shape to send):

```sh
ocmgr connection update <id> --config '{"tightknit":{"enabled":true}}' --json
```

**Check**: the JSON's `config.tightknit` is `{"enabled":true}` and `changed`
lists `tightknit`. Have the owner enter `tightknitApiKey` in the vault field,
or store it from a private JSON file holding only that property with
`ocmgr connection update <id> --secret-file /private/path/tightknit.json --json`.
Then run `ocmgr connection verify <id> --json`.

**Check**: `details.tightknit.ok` is `true`, with the feed count and
permissions. Run `ocmgr ingest <id> --json` and check skipped-count
warnings. Unknown Slack authors are skipped, not created from Tightknit names
or addresses. Only feeds mirroring a channel this Slack connection reads are
walked (public, unarchived, inside `channels` when set); a private-channel feed
is never requested, so if a feed's posts are missing, check that its channel is
selected on the Slack connection. Only site posts are included; Slack-authored posts, site replies
and reader counts are not imported. This option adds a phase to Slack ingests,
not a new automatic history poll. No real-key validation has been performed.

## Zoom, Calendly, YouTube and Typeform (reviewed pieces)

These four are `piece:*` kinds: reviewed Activepieces mappings run in the pieces
host (`https://ocmgr.com/docs/sources/pieces`, "Hand-off 28 sources", says what each reads and never
reads). Confirm the current live-test evidence for each connector; do not infer a
passed import from account setup. Every address they produce is unverified.
Start every one with its setup descriptor:

```sh
ocmgr connection setup piece:zoom --json      # or piece:calendly, piece:youtube, piece:typeform
```

**Zoom** supports standalone webinars (default) or Zoom Events. Meetings are
not read. Keep the products in separate connections and separate Zoom apps.
Authorizing the same app for the same user on another connection can invalidate
the previous grant. The owner creates a user-managed General App for each product
in the Zoom App Marketplace, with public client OAuth off. Datum uses the
confidential client credentials and PKCE. For webinars, request
`webinar:read:list_webinars`, `webinar:read:list_registrants` and
`webinar:read:list_past_participants`; attendance needs Pro or higher with a
webinar licence. For Events, set config to `{"product":"events"}` and request
`zoom_events:read:list_events`, `zoom_events:read:event_registration` and
`zoom_events:read:event_attendance`; this needs Events or Webinars Plus.
No write scopes are needed. Then:

```sh
ocmgr connection create --kind piece:zoom --config '{}' --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:zoom --json               # the owner completes Zoom's consent in a browser
ocmgr connection verify <id> --json
ocmgr ingest <id> --json
```

**Check**: `verify` is `ok`; after the ingest, `ocmgr activity --source generic --json`
shows `event_registered` and `event_attended`, and `run_query` over
`analytics.events` has one row per webinar, with `connector` `piece:zoom`
(`source` is `generic` for every piece). Polling is hourly; there is no
webhook. Events mode also produces `session_attended` for actual session joins,
using ticket-based identities and a shared event thread. It excludes drafts,
recording views and lobby-only visits. Check skipped counts for missing times
or missing/ambiguous ticket IDs. Cancellation updates the event status.
Licensed-account tests imported webinar registration and attendance plus private
Events registration and attendance across two sessions; repeated imports kept
the same activity records. Verify both product connections remain authorized
after setting up the second. Recurring occurrences, cancellation and large event
lists still need separate live acceptance; do not infer those from this fixture.

**Calendly**. The owner creates a personal access token and finds their user
and organization URIs (`GET https://api.calendly.com/users/me` →
`resource.uri` and `resource.current_organization`). Store the token and two
random values as secrets, never in `--config`:

```sh
ocmgr connection create --kind piece:calendly --config '{"user":"https://api.calendly.com/users/<uuid>","organization":"https://api.calendly.com/organizations/<uuid>"}' --secret apiKey=<token> --json
ocmgr connection update <id> --secret secret=$(openssl rand -hex 32) --secret webhookSigningKey=$(openssl rand -hex 32) --json
ocmgr connection verify <id> --json
ocmgr ingest <id> --json                       # the history walk
```

**Check**: `ocmgr inbound list --connection <id> --json` shows a delivery after
a test booking. ocmgr subscribes the webhook itself, to
`<public URL>/webhooks/piece/<id>/<secret>`, with `webhookSigningKey` as
Calendly's signing key, and the gateway refuses any delivery whose
`Calendly-Webhook-Signature` does not verify. Never print either value. If the
worker reports that it cannot subscribe, one of the two is missing or shorter
than 32 characters; `connection update` refuses a `secret` shorter than that
(`USAGE`), and `connection verify` reports one stored before the floor, which
the gateway refuses.

**YouTube**. The owner enables the YouTube Data API v3 and makes a Web OAuth
client with `youtube.force-ssl`. Google requires this scope for comment reads and
bundles comment management into the permission; Datum uses GET requests only.
Reconnect existing `youtube.readonly` grants. `uploads_playlist` is the channel id with
its leading `UC` replaced by `UU`:

```sh
ocmgr connection create --kind piece:youtube --config '{"uploads_playlist":"UU<rest of the channel id>"}' --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:youtube --json
ocmgr connection verify <id> --json
ocmgr ingest <id> --json
```

**Check**: comments appear as `comment` activity with the video as the thread.
No email exists for this source; matching relies on names and profile links.

**Typeform**. The owner registers a Typeform developer app. Ask which form, and
whether a hidden field carries their own member id or which email question
identifies the respondent; no other answer is ever read:

```sh
ocmgr connection create --kind piece:typeform --config '{"form_id":"<id>","identity_field":"member_id"}' --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:typeform --json
ocmgr connection update <id> --secret secret=$(openssl rand -hex 32) --secret webhookSigningKey=$(openssl rand -hex 32) --json
ocmgr connection verify <id> --json
ocmgr ingest <id> --json
```

**Check**: `form_submitted` activity carries only the form's title; `ocmgr
members show <memberId> --fields emails` shows at most the one named email.
ocmgr subscribes the form's webhook itself with `webhookSigningKey` as its
secret, and the gateway refuses a delivery whose `Typeform-Signature` does not
verify.

Bluesky is not available: the pinned piece cannot read replies or mentions of
an account. Do not offer it.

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

## Relay the app setup guide

Read `ownApp` from `describe_connector` or `ocmgr connection setup <kind> --json`.
Relay each numbered step, its link, warning and every value exactly as returned.
Keep redirect URI encoding intact; use the cell's own redirect, never the OAuth
relay URL. Explain `empty` as “Leave empty” and `after_connect` as deferred; use
`prepare_connection_webhook` after saving for an actual webhook URL. Never invent
a connection ID or secret URL. Keep required and destination scope groups distinct.
For HubSpot project apps, copy the returned auth JSON under config in
`src/app/app-hsmeta.json`; keep destination scopes in `optionalScopes` and run
`hs project upload`. The webhook JSON is a template: replace its target URL only
after `prepare_connection_webhook` returns the connection’s secret URL.

For a new Reddit OAuth app, relay the API-access approval step and its warning
before app registration.

When `instanceApp` is true, explain `humanSteps[0].what_to_say` and the
`ownApp.instance` permission and creation facts first. After saving the connection,
call `connect_connection` with its ID and give the owner the returned `human_url`
for approval. The setup links and callback URLs cannot start consent. Top-level `inputs`
keep the instance path’s requirements; resolve the disclosure’s step input names
against `ownApp.inputs` for the customer app’s field definitions. Offer the own-app path only when
`ownApp.customerApp` is true, saving `app: 'customer'` for that choice. A guide
with `mode: 'token'` asks for a personal access token, not an OAuth app.
`humanSteps` remains the complete prose fallback, including all copyable values.
