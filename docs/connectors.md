# Connectors, and what each one is worth

[Community presence](presence.md) records known-account daily visits separately from contribution activity. Discourse snapshots and identified PostHog community pageviews are opt-in; other sources can submit authenticated daily records.

## Sources and what they can match on

Matching is only as good as what a source carries. The deterministic tier is
mostly verified email; without one, a source's identities can only reach the
probabilistic tier and the human review queue.

| | Emails | Profile refs (GitHub, LinkedIn, …) | Avatars | History | Credential |
|---|---|---|---|---|---|
| **Slack export** (kind `slack-export`) | **none** — 0 of 3,518 identities across two real communities, and 0 of 750 in a third | almost none: **0** GitHub, and 3 of 3,490 with a LinkedIn URL in their *profile* | every identity, but over half are Slack's default art | full, any plan, including channels a bot never joined | none: a ZIP path |
| **Slack API** (kind `slack`) | yes, `profile.email` via `users:read.email` | the same profile fields | the same images | only what the bot can see, and opt-in | `SLACK_BOT_TOKEN` |
| **GitHub** (kind `github`) | public profile email (needs `read:user`; the run continues without it) plus commit author addresses | the login itself, and profile links | yes | public repo activity | `GITHUB_TOKEN` |
| **Common Room migration** (kind `commonroom`) | unverified; native links require review | independently splittable account claims | source assertions | REST, MCP or completed bundles; reconciliation required | vault token, OAuth or files |
| **CSV** (kind `csv`) | whatever the spreadsheet holds, and never *verified*: a pasted address is a claim, so it can only ever match an address a source proved (ADR 0008) | whatever columns the catalogue mapping names | the `Avatar URL` column, if there is one | one snapshot; a file has no history | none: a file or a directory path |
| **DEV** (kind `dev`) | none | website, GitHub and Twitter links | yes | organization articles/comments | `DEV_API_KEY` |
| **Stack Overflow** (kind `stackoverflow`) | none | website links | yes | questions/answers for selected tags | optional `STACKEXCHANGE_KEY` |
| **HubSpot piece** (kind `piece:hubspot`) | unverified contact emails | none | none | contact backfill and webhook hydration | customer OAuth app |
| **Reddit piece** (kind `piece:reddit`) | none | subreddit author handles | none | post metadata, backfill and polling | customer OAuth app |
| **PostHog piece** (kind `piece:posthog`) | unverified person properties | distinct IDs | none | person backfill and event polling | personal API key |
| **Zoom piece** (kind `piece:zoom`) | unverified registration and attendee addresses | none | none | webinar or Zoom Events registrations and attendance with one event per webinar or Zoom Event; session attendance for Events and, opt-in, past webinar occurrences; backfill and hourly polling; no registration answers | customer OAuth app |
| **Calendly piece** (kind `piece:calendly`) | unverified invitee addresses | none | none | bookings and cancellations by webhook, backfill walk, one event per scheduled event; no answers | personal access token |
| **YouTube piece** (kind `piece:youtube`) | none — YouTube exposes no address | commenter channel URLs | channel avatars | comments and inline replies on the channel's uploads; backfill and hourly polling; words never stored | customer OAuth app |
| **Typeform piece** (kind `piece:typeform`) | the one email answer the operator names, unverified | none | none | one activity per response by webhook and backfill; no answer text stored | customer OAuth app |
| **Salesforce piece** (kind `piece:salesforce`) | none: sink-only | none | none | none — it writes Contacts, and nothing ingests from it | customer connected app |
| **Segment** (kind `segment`) | none: sink-only | none | none | none — community events and user properties | source write key and Public API token |
| **Mixpanel** (kind `mixpanel`) | none: sink-only | none | none | none — community events and user properties | project token and GDPR OAuth token |
| **PostHog Analytics** (kind `posthog-analytics`) | none: sink-only | none | none | none — community events and user properties | project API key and personal API key |
| **BigQuery** (kind `bigquery`) | none: sink-only | none | none | none — it writes members, organisations and activity tables for BI | service account JSON (vault only) |
| **Amplitude** (kind `amplitude`) | none: sink-only | none | none | none — it sends community activity and user properties | project API key and secret key |
| **Snowflake piece** (kind `piece:snowflake`) | none: sink-only | none | none | none — it writes member, organisation and activity tables | programmatic access token |
| **Postgres piece** (kind `piece:postgres`) | none: sink-only | none | none | none — it writes a members table, and nothing ingests from it | role and password |
| **S3 piece** (kind `piece:s3`) | none: sink-only | none | none | none — it writes gzipped JSONL, and nothing ingests from it | AWS access key |
| **Google Sheets piece** (kind `piece:google-sheets`) | none: sink-only | none | none | none — it writes member and organisation rows keyed on our id, and nothing ingests from it | customer OAuth app |
| **Enrichment** (kind `enrichment`) | verified email or LinkedIn is input only; returned addresses and phones discarded | optional LinkedIn URL | none | capped, cached PDL/Apollo lookups | customer provider API key in the vault |
| **Generic** (kind `generic`) | unverified by default; admin trust dial | mapped profile URLs | mapped URL | push or receive JSON | HMAC or secret URL |
| **Meetup** (kind `meetup`) | none | none | available photos | group events/RSVPs; live API unverified | OAuth or `MEETUP_ACCESS_TOKEN` |
| **Luma** (kind `luma`) | unverified by default; opt-in self-registration trust | none | none | calendar events, registrations and attendance proxies; fake-tested | calendar API key in vault (Luma Plus) |
| **Discord** (kind `discord`) | none | none | yes | joins, text/announcement message metadata, active/archived thread messages and creation | `DISCORD_BOT_TOKEN` |
| **Discourse** (kind `discourse`) | the whole member list, with an admin key — `verified` when the account is activated and not staged | the website slot, the bio, custom user fields, and — uniquely — every login provider the member signed in with, so a "Sign in with GitHub" member links to their GitHub identity **without an address at all** | yes | topics and posts, forum-wide | `DISCOURSE_API_KEY` + `DISCOURSE_API_USERNAME` |
| **Higher Logic Vanilla** (kind `vanilla`) | users and confirmed emails | source profile URLs | yes | discussions, comments and reactions | `VANILLA_API_TOKEN` |
| **Bevy** (kind `bevy`) | unverified addresses when provided | source profiles and scoped SSO | available photos | gated tenant API walker; authenticated webhooks | vault API key and webhook secret |
| **Gainsight Customer Communities** (kind `gainsight-cc`) | unverified user emails | source profiles and scoped SSO | available photos | five topic families, replies and answers | vault client credentials |
| **Gradual** (kind `gradual`) | unverified member emails | source profiles | available photos | four change feeds; 20 documented webhook semantics | vault client credentials |
| **Bettermode** (kind `bettermode`) | members and explicit verification status | source profiles | available photos | GraphQL history and signed live events; historical reaction dates unavailable | vault app credentials |
| **Circle** (kind `circle`) | visible unverified member emails | source profiles | available photos | published posts, comments, events and RSVPs; explicit request budget | vault Admin API token |
| **Flarum** (kind `flarum`) | quiet members; confirmed email only when disclosed | source profiles | available photos | Flarum 1.8 discussions and complete comment pages | vault bound API key |
| **Verint Community** (kind `verint`) | permission-scoped users | source profiles | available photos | Community 13 forums, threads and replies; see acceptance gates | vault API credentials |

The new native community adapters require tenant acceptance before a Common
Room parity claim. Bevy defaults disabled pending an authoritative tenant API
contract; six Gradual event semantics require validated mappings. See
[native connector coverage and setup](native-community-connectors.md) and
[the next four adapters](community-connectors-wave-two.md).

## External ID scope

The read-only `idScope` in `ocmgr connection kinds --json`, `list_connectors`
and `describe_connector` controls erasure tombstones. `global` means one
tombstone across every connection of the same id namespace within one
workspace; `instance` means `(connection_id, external_id)`. Two forums can each
have user `42` without one person's erasure suppressing the other. Slack API and
export share the namespace `slack`. `piece:reddit` is global in a namespace of
its own, because a Reddit username is the same person in every subreddit while
its source kind, `generic`, is shared with every other mapping; `piece:youtube`
is global for the same reason, keyed on a commenter's YouTube channel id.
`piece:zoom` (registrant ids), `piece:calendly` (invitee uuids) and
`piece:typeform` (a hidden field, an email answer or a response token) are
instance-scoped. CSV, Common
Room and every other catalogue piece (sink-only kinds included) are
instance-scoped. All `fixture-*` kinds are instance-scoped. Bevy, enrichment
and judgment conservatively use instance scope. Scope is connector metadata, not an
editable connection setting. An instance tombstone holds on every connection
of its kind that reads the same instance (the same forum URL, Circle community
or Bettermode network), so a second connection to the same forum inherits it;
CSV, generic, Common Room and piece connections name no instance, and theirs
stays on the connection.

## Pieces

| Kind | Pinned package | Intake | Auth | ID scope |
|---|---|---|---|---|
| `piece:hubspot` | `@activepieces/piece-hubspot@0.9.0` | contact/company enrichment, incremental polling and webhook hydration ([setup](hubspot.md)) | customer OAuth app, or the instance's | `instance` |
| `piece:reddit` | `@activepieces/piece-reddit@0.2.1` | submission/comment trees and a separate comments feed; 15-minute polling | customer OAuth app | `global` |
| `piece:posthog` | `@activepieces/piece-posthog@0.5.4` | person pages; 15-minute event polling | OCMGR OAuth (HTTPS) or personal API key | `instance` |
| `piece:zoom` | `@activepieces/piece-zoom@0.8.0` | webinar or Zoom Events registrations and attendance, one community event per webinar or Zoom Event; session attendance for Events and, opt-in, past webinar occurrences; hourly read-recipe polling | customer OAuth app | `instance` |
| `piece:calendly` | `@activepieces/piece-calendly@0.6.0` | bookings and cancellations by webhook, one community event per scheduled event; backfill walk | instance OAuth app consent, or personal access token | `instance` |
| `piece:youtube` | `@activepieces/piece-youtube@0.7.0` | comments and paged replies on the channel's uploads; hourly read-recipe polling | customer OAuth app | `global` |
| `piece:typeform` | `@activepieces/piece-typeform@0.6.1` | one activity per response to a named form, by webhook; backfill pages | instance OAuth app consent, or customer OAuth app | `instance` |

An `instance` piece whose mapping declares `identity_scope` refuses a
`connection update` that changes those keys, because they decide whose ids the
connection reads (CF-likdizza): PostHog's `projectId` and `region`, and HubSpot's
`hubspotPortalId`, which may be set once on a connection that had none. Make a
new connection for another project or portal.

Piece backfill checkpoints bind the source settings and reviewed mapping, including
the selected form, subreddit, playlist and identity-field interpretation. After
changing those settings or upgrading a mapping, restart with
`ocmgr ingest <connectionId> --cursor null --json`. Positioned legacy checkpoints
without a binding also require this explicit restart. Credential refresh and JSON
property ordering do not change the binding. Polling uses separate durable state
and resets its checkpoints when connection settings change.

An import refreshes the profiles of the members it touches in the same
transaction as each page. Re-importing an existing account therefore applies
changed source names and other profile fields without waiting for matching.
Unchanged profiles emit no additional `member.updated` event. To recover a
profile left stale by an earlier release, repeat the import from a null cursor;
replayed observations remain deduplicated while the profile is rebuilt.

This table is checked against the catalogue pins. [Pieces setup](pieces.md)
covers callbacks, the HubSpot subscription step, the four hand-off 28 sources
(what each reads and never reads, scopes, live and backfill, limits), runtime
isolation and installation. Every imported identity field is unverified. No piece write
action is exposed as an outbound integration.

### Sink-only pieces

A `piece:*` kind comes from a reviewed mapping in either direction. These five
are named by a *sink* mapping (`packages/connectors/catalogue/sinks/`) and by no
ingest one, so a connection of one of them holds the credential a sink writes
with and reads nothing at all: `connection verify` says "sink-only connection"
and `ocmgr ingest` refuses. [Sinks](sinks.md) is the page.

| Kind | Pinned package | Writes | Auth | ID scope |
|---|---|---|---|---|
| `piece:salesforce` | `@activepieces/piece-salesforce@0.7.8` | Contacts, upserted by external id | customer connected app (production orgs) | `instance` |
| `piece:snowflake` | `@activepieces/piece-snowflake@0.3.5` | one row per member, `MERGE INTO` | service user and password | `instance` |
| `piece:postgres` | `@activepieces/piece-postgres@0.3.1` | one row per member, `INSERT … ON CONFLICT` | role and password, TLS always on | `instance` |
| `piece:s3` | `@activepieces/piece-amazon-s3@0.7.0` | gzipped JSONL, one object per day | AWS access key, `GetObject` **and** `PutObject` | `instance` |
| `piece:google-sheets` | `@activepieces/piece-google-sheets@0.17.0` | one row per member and per organisation in named tabs, found by our id in column A | customer OAuth app, `spreadsheets` scope | `instance` |

HubSpot is in both tables as one kind: `piece:hubspot` reads contacts and the
`hubspot` sink mapping writes them, through one installed copy of one piece.

## OAuth providers

Common Room migration uses OAuth discovery with a public client metadata document at
`/connect/commonroom/client-metadata.json` and callback `/connect/commonroom/callback`;
loopback installations use provider-supported client registration. No shared client secret is shipped.

For the other OAuth connectors, each workspace uses its customer's own OAuth app. OCMGR does not supply shared
client credentials. The connector declares its endpoints, scopes, PKCE and token
client-auth method. Run `ocmgr connection setup meetup --json` to see the inputs
and the exact redirect URI to register with the provider:
`<OCMGR_PUBLIC_URL>/connect/meetup/callback`.

1. Register your provider app with the redirect URI printed by setup.
2. Create the connection with its ordinary non-secret config and store the app
   credentials in the vault using `--secret clientId=<id> --secret clientSecret=<secret>`.
3. Run `ocmgr connection connect <connectionId> --json` (or `ocmgr connect meetup`
   when exactly one Meetup connection exists). Relay `human_url` and
   `what_to_say`; the human opens the link while signed in as a workspace owner.
4. After approval, run `ocmgr connection verify <connectionId> --json`. Then ingest.
   `ocmgr connection show <connectionId> --json` reports scope, expiry and status,
   with credential names only.

An expired refresh grant sets `needs_reauth`; choose **Reconnect** in Settings →
Sources. If the source was paused before revocation or you pause it during
consent, it stays paused after authorization. Choose **Resume** when you want
scheduled collection to start again. Normal verification and ingestion refresh
tokens before expiry. A dry run never refreshes or changes credentials: verify normally first if its token
needs refreshing. Client IDs and secrets are per connection, not instance env
variables. To change one, use `ocmgr connection update <id> --secret clientSecret=<new>`.
Both config changes and credential changes need admin over REST/MCP, because a
connector's endpoint determines where its stored credentials are sent.

State expires after ten minutes and is bound to the exact workspace, session,
connector and app configuration. The callback accepts the provider's cross-site
redirect only with that single-use state. A rejected or failed exchange needs a
new connection attempt. Access tokens, refresh tokens and PKCE verifiers stay
encrypted in the workspace vault.

Served to agents as `ocmgr://docs/connectors`. A connector's value is not
how many rows it brings; it is which of them can be *matched*. This page says
what each source contributes to that.

| Kind | Credential | Brings | Emails | ID scope |
|---|---|---|---|---|
| `github` | workspace-owned GitHub App or `GITHUB_TOKEN` (`read:user` for profile emails) | org members, their profiles, commit authorship | public profile email (~30% of people), noreply commit addresses | `global` |
| `slack-export` | none — a ZIP path | full history on any plan, including channels no bot joined | **none** in an ordinary export; a compliance export carries them, verified only for the workspace's own signed-in members | `global` |
| `slack` | workspace-owned Slack app or `SLACK_BOT_TOKEN` (+ `users:read.email`) | the member list, channel membership, opt-in history | `profile.email` for everyone | `global` |
| `discourse` | `DISCOURSE_API_KEY` **and** `DISCOURSE_API_USERNAME` (the key impersonates that account) | users, posts, categories, and every login provider a member signed in with | an "All Users" key only; `connection verify` reports `details.adminApi` and `details.emailAccess` | `instance` |
| `enrichment` | customer PDL or Apollo API key in the vault | capped profile enrichment; [setup and usage](enrichment.md) | lookup input only; returned emails and phones discarded | `instance` |
| `judgment` | customer TypeSafe API key in the vault | a measured second opinion on a pair the matcher is unsure about; ingests nothing; [setup and calibration](matching.md) | never sent: a state carries domains, handles, names, bios, titles, companies, locations and URLs only | `instance` |
| `commonroom` | REST token, MCP OAuth or customer-operated export bundle | reconciled history through `ocmgr migration`; [runbook](migration.md) | imported unverified | `instance` |
| `csv` | none — a file or a directory path | whatever a spreadsheet holds | often, and often wrong | `instance` |
| `dev` | `DEV_API_KEY` | organization members, articles and comments | none | `global` |
| `stackoverflow` | optional `STACKEXCHANGE_KEY` | question/answer authors across selected tags | none | `global` |
| `generic` | per-connection HMAC secret or secret URL; API key for push | JSON mapping, durable log and replay | unverified by default; admin trust dial | `instance` |
| `meetup` | OAuth or `MEETUP_ACCESS_TOKEN` | group memberships, events and RSVPs; live API unverified | none | `global` |
| `luma` | Calendar API key in vault (Luma Plus) | calendar events, guest registrations and attendance; live and simulated tests | unverified by default; opt-in trust for self-registered accounts | `global` |
| `discord` | instance bot consent, or customer `DISCORD_BOT_TOKEN` | server members, joins, message metadata and active threads | none | `global` |

These twelve kinds, the [four native community platforms](#native-community-platforms), and the three reviewed pieces are accepted by `--kind`; synthetic `fixture-*` kinds are also available. `generic` supports durable push and receive. `enrichment` stores BYO provider credentials and serves `ocmgr enrich`; it has no source backfill. Source kinds describe provenance and are a different list from connector kinds.

Only `slack` — the Web API connector, never `slack-export` — can be a **routing
destination**, because an export is a ZIP path with no token. `verify` reports
`details.chatWrite`, which is what decides whether a rule may be enabled at all;
`docs/routing.md` is the page.

### Scheduled walks: incremental or full reconciliation

A connector with a schedule declares what each scheduled walk reads
once its first walk has completed, and `list_connectors` (`ocmgr connection
kinds --json`, `GET /v1/connectors`) reports it as `scheduledWalk`:

- `incremental` — the walk reads since a checkpoint of its own: Vanilla,
  Gainsight CC, Gradual, Stack Overflow, Discord, Luma and Slack (opt-in; see
  [Slack polling](#slack-polling)). Its runs are `poll` runs, and a
  tag-filtered routing rule treats what they bring as live.
- `reconciliation` — the walk re-reads the whole source every cycle: GitHub, Discourse,
  Flarum, Verint and Circle (daily), and Bevy (every 15 minutes, from page one).
  Its runs are `backfill` runs, history to routing: an old reply first seen on
  such a walk, in a category newly readable or one missed earlier, is not
  announced as new (owner decision 2026-10-01, CF-meduikzl). The connector's
  webhooks are its live path. Bevy's `webhookSecret` is optional, but an install
  without it has no authenticated webhook receiver and therefore no live path:
  its scheduled walks remain history. Configure the webhook secret and the
  provider's webhook delivery to enable live routing.

GitHub reconciliation is enabled by default, including a complete members walk
to finish the [organisation upgrade](api.md#organisations-are-derived-not-declared).
Set its `enabled` config to `false` to disable recurring collection. GitHub checkpoints
bind the REST `perPage` size: after changing it, restart with
`ocmgr ingest <connectionId> --cursor null --json`. Legacy checkpoints without a
page size restart at the first member page with a warning, retaining their
snapshotted repository list. Each repository page checks the current organisation,
repository selection, fork and archive settings before reading activity. A repository
that leaves scope is skipped and the walk resumes at the next one. Existing source
IDs deduplicate the replay.

The value is decided from each connector's own cursor semantics and declared on
the connector (`polling.walk`), which `runBackfill` reads; there is no list of
kinds anywhere else. Vanilla's periodic full sync (`fullSyncHours`, daily by
default) re-reads everything on that one cycle and is still labelled a poll.


## Creating the customer's GitHub or Slack app

An instance needs `OCMGR_MASTER_KEYS`, browser sign-in and a public HTTPS
`OCMGR_PUBLIC_URL` reachable by both vendors. Sign in as a workspace owner.
These source apps are separate from the apps used by "Sign in with GitHub/Slack":
their routes begin `/connect/`, not `/auth/callback/`. Each community owns its
app; OCMGR supplies no shared source OAuth client.

### GitHub App

GitHub backfill caches profiles within one connection, run and credential.
Restart all workers when upgrading from a release that shared the profile cache
by login. Previously imported profile observations remain in the graph.

Create a connection for the organisation, then request the browser link:

```sh
ocmgr connection create --kind github --config '{"org":"<org>"}' --json
ocmgr connection connect <connectionId> --json
```

Open the returned `human_url` while signed in. The page submits the shipped
manifest to GitHub; create the app named **OCMGR for your organisation**, then install it in that organisation.
GitHub redirects to `/connect/github/manifest`; OCMGR converts the code and
encrypts the app ID, client credentials, webhook secret and private key in the
connection's workspace vault. The installation webhook verifies that GitHub still
reports an active installation for this organisation before pinning its ID.
If that webhook has not arrived, verification discovers the matching installation.

**On an instance with its own GitHub App** (the six `OCMGR_GITHUB_APP_*`
variables, ADR 0026's 2026-11-12 amendment),
the same `human_url` sends the owner to install that public app instead of
creating one. GitHub returns them to `/connect/github/setup`, then asks them to
sign in to GitHub so OCMGR can check, at `/connect/github/callback`, that they
have an active administrator membership in the GitHub organisation that owns the
installation and that it is the organisation this connection names. After upgrading
from the visibility-only check, an organisation owner must reconnect each existing
instance GitHub App connection. Complete the API and worker rollout before reconnecting.
GitHub reports installation visibility and the caller's role separately.
[Installation access](https://docs.github.com/en/rest/apps/installations#list-app-installations-accessible-to-the-user-access-token).
[Organisation membership](https://docs.github.com/en/rest/orgs/members#get-an-organization-membership-for-the-authenticated-user).
The workspace vault then holds a grant bound to this connection and that
installation, never the app's keys. Events arrive at the shared
`/webhooks/github/app` and are routed by installation ID; one installation
belongs to one workspace at a time, and uninstalling the app marks the
connection `needs_reauth`. To use a customer-owned app on such an instance,
create the connection with `"app": "customer"` in its config.

```sh
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
```

Check `ok:true` and `details.auth:"app"`. Verification checks the App JWT,
organisation installation and granted permissions. `details.webhookDelivery`
is `recent`, `quiet`, `failing` or `unknown`; quiet means no delivery in
the last day, not necessarily a broken app. A failed delivery probe does not
invalidate working backfill access. Runtime tokens expire after the period GitHub
returns and are cached only in memory, separately for each connection, organisation,
installation and private key. The existing PAT path remains supported indefinitely.

Owners can check **Sources → GitHub → Settings → Check repository access** to
list repositories the stored credential can discover, including public/private
and archived labels. This read applies the connection’s saved repository, fork
and archive filters and imports nothing. The same check is available with
`ocmgr connection discover <connectionId> --json`, the `list_discovered_targets`
MCP tool, or `GET /v1/connections/{id}/discover`.

A GitHub App limited to selected repositories can still read public repositories.
For an exclusion test, use a private repository that is not selected and ensure
saved import filters do not already exclude it. A missing repository can reflect
either provider access or these filters; this check does not change either.

The implementation follows [GitHub's manifest flow](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
and [App webhook delivery API](https://docs.github.com/en/rest/apps/webhooks#list-deliveries-for-an-app-webhook).

### Slack app

At [Slack apps](https://api.slack.com/apps), generate a token under **Your App
Configuration Tokens** for the target workspace. Supply it once as the
`configToken` secret, then open the returned connection link:

```sh
ocmgr connection create --kind slack --config '{"history":false}' --secret 'configToken=<configuration-token>' --json
ocmgr connection connect <connectionId> --json
```

Confirm app creation in the signed-in browser. OCMGR creates an app using
`deploy/slack-manifest.yaml`, commits its encrypted client credentials and
signing secret, then updates the manifest to enable the signed Events API endpoint.
Creating without event subscriptions first lets the new signing secret be stored
before Slack sends its URL verification challenge. Installation uses OAuth v2 at
`/connect/slack/callback`; the bot token is encrypted, while `teamId` and
`botUserId` go into non-secret config. The configuration token is removed after
use. A previously pinned connection refuses an installation into another workspace.

```sh
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
```

Check `ok:true`, `details.auth:"manifest"`, `details.emailScope:true` and
`details.manifestStale:false`. If a shipped manifest changes, generate another
configuration token, update the connection's named secret and reconnect:

```sh
ocmgr connection update <connectionId> --secret 'configToken=<new-configuration-token>' --json
ocmgr connection connect <connectionId> --json
ocmgr connection verify <connectionId> --json
```

The existing app is updated, then Slack asks for installation approval again so
new scopes can take effect. If creation succeeded but enabling events failed,
the app credentials remain encrypted; repeat the update sequence with a fresh
configuration token. Existing pasted bot tokens remain supported indefinitely.

The implementation follows Slack's [manifest creation](https://docs.slack.dev/reference/methods/apps.manifest.create/)
and [manifest update](https://docs.slack.dev/reference/methods/apps.manifest.update/)
APIs. Operator tokens, OAuth codes and credential responses must never be copied
into support logs.

Slack API imports and signed events exclude bot/app accounts, including ID-only
memberships, reactions and replies. Slack's `users.list` metadata seeds a bounded
classification cache; unknown actors use `users.info` in batches of at most 20.
The cache is bound to the connection and the workspace confirmed by `auth.test`.
Legacy graph membership alone does not prove an account is human. A pending batch
re-reads its source page without advancing history/Tightknit marks, so continuation
can cost one additional source request per 20 new actors. Empty polls still make
no requests; a page using cached actors validates the token's workspace once.

If Slack cannot expose a referenced user or returns incomplete classification,
OCMGR fails the page with an access hint instead of discarding possible human
activity. Repair `users:read`/Slack Connect visibility and retry. Pages containing
more than 1,000 distinct actors fail before advancing; reduce `messagesPerPage`
or `membersPerPage` and retry. Previously imported bot records are not deleted.

**On an instance with its own Slack app** (the four `OCMGR_SLACK_APP_*`
variables, ADR 0026's 2026-11-12 amendment),
a Slack connection created with no `configToken`, client credentials or token
of its own skips app creation: the connection link goes straight to Slack's
consent screen for that public app, and `/connect/slack/callback` stores the
workspace's bot token with a grant bound to this connection and its team, never
the app's client or signing secret. Events arrive at the shared
`/webhooks/slack/app`, which answers Slack's URL check and routes by `team_id`.
One Slack workspace feeds one connection at a time, and removing the app or
revoking its token marks the connection `needs_reauth`. Slack paces history
reads for apps outside its Marketplace, so a community that wants history before
OCMGR is listed should create the connection with `"app": "customer"` in its
config and use the manifest flow above.

### Slack polling

The Slack Web API connection polls every 30 minutes when its `enabled` switch
is on. It is **off by default**: an app that receives the Events API already
gets messages live, and Slack's `conversations.history` limits for apps outside
the Marketplace are tight. Switch it on when the [Tightknit
companion](#tightknit-companion-on-slack) is on (Tightknit has no webhook for a
new post, so without a poll its site posts arrive only when somebody runs an
ingest), or when message history is wanted without the Events API.
`connection verify` says so: `details.polling` is `{enabled, intervalMinutes,
recommended, reasons}`, and the message ends with the command when the
companion is on and polling is not.

```sh
ocmgr connection update <slackConnectionId> --config '{"enabled":true}' --json
ocmgr connection verify <slackConnectionId> --json   # details.polling.enabled is true
ocmgr connection kinds --json                        # slack's scheduledWalk is "incremental"
```

The first walk after enabling reads everything (users, channel membership,
history when `history` is on, then the Tightknit feeds) and is recorded as a
`backfill` run. Every scheduled run after the first complete walk is a `poll`,
which a tag-filtered routing rule treats as live, and reads only what can have
moved. A connection walked by a release that predates polling has a completed
ingest but no poll state: its first poll starts from when that ingest began,
as if it were the walk, rather than walking everything again as a `poll`:

- **Tightknit**, from each feed's watermark. A feed with no watermark (its
  channel newly selected or joined, or the companion newly switched on) is read
  only from the same baseline as a new channel: an older site post is history,
  which a poll would label live. A run recorded as history (an `ocmgr ingest`
  somebody ran) reads such a feed from its start, and a walk (`--cursor
  '{"stream":"users"}'`) ignores the watermarks and reads every feed whole, so
  nothing a poll left behind is lost.
- **History**, when `history` is on, from each channel's high-water message
  `ts` (Slack's `oldest`), and only when the connection has **no live Events API
  delivery of messages** in the last 24 hours: a signed `message` event ingested
  through the webhook in that window proves the subscription is verified and
  flowing, and the same message is not read twice by two paths. A day without
  one sends the next poll back to history, from the high-water, so a broken
  subscription costs at most a day of lateness and never a message. While
  deliveries flow, each poll moves a channel's high-water up to the newest
  message the Events API delivered in that channel (never past now less five
  minutes, never back), so the first history poll after a quiet weekend reads
  from each channel's last delivery rather than from the first walk. A channel
  whose deliveries stopped keeps its mark at its last one, so what Events
  missed there is read once history is read again; a message Events dropped
  before a later delivery in the same channel is not re-read. The live check reads the
  connection's webhook runs first, so an install with no Events subscription
  answers it without touching its activity rows. A channel
  with no high-water yet (created, joined or selected since, or every channel
  the first time `history` is switched on) is read only from the start of the
  last complete walk or poll, less five minutes, and that becomes its mark.
  What was posted before is history: a poll's runs are live to a tag-filtered
  routing rule (ADR 0037's amendments), so a poll never reads it. A walk does,
  as a `backfill` run: `ocmgr ingest <slackConnectionId> --cursor
  '{"stream":"users"}' --json`.
- **The member list, the channel list and channel membership** at most once a
  day, and at once when `channels` or `includeArchived` changes. In between,
  the poll walks the channel list it stored.

**Thread replies are paged.** With `history: true`, an initial walk drains
`conversations.replies` for each root before advancing that channel's history
watermark. Cursor checkpoints retain the pending roots and reply page, so a
retry does not skip later replies. Missing thread permissions or deleted
threads produce warnings and `unavailableThreads`; rate limits defer the page.

A poll that reads history also scans one older history page per selected
channel, then drains newly added replies on its roots. The scan rotates across
polls. Its lower timestamp bound advances only after a complete channel scan,
so a reply on a later page is not lost between polls. This costs one extra
history request per channel per poll, plus reply pages for changed threads.
Large channel histories can take several polls to revisit; this is catch-up,
not an instant-delivery guarantee. The old roots and replies before the scan
baseline are not emitted as live activity. Expired scan cursors restart safely.
Events API subscriptions remain the live reply path; when those deliveries are
active the existing poll policy leaves history to Events. Tightknit's own
`answer_count` remains separate from the observed reply activities.

The state lives in the connection's piece store under `slack:poll` (`walkedAt`,
`since`, `refreshedAt`, the stored channel list and each channel's high-water) and
commits with each page. A channel's high-water moves only once its paging
reaches the end, so a poll that stops between pages re-reads rather than skips.
A rate-limited poll honours `Retry-After` (`ConnectorRateLimitError`), keeps its
cursor and resumes; concurrency is never raised to catch up, and nothing runs
faster than the declared 30 minutes. A cursor stored before polling existed
resumes as the walk it was; to force a full re-walk of an enabled connection,
start one explicitly: `ocmgr ingest <slackConnectionId> --cursor '{"stream":"users"}' --json`.

**What an idle poll costs, measured** against the in-process fakes
(`packages/connectors/slack/test/poll.test.ts`): when history is due, the poll checks current channel metadata
before each history page, including the scan for replies to older roots. With
two selected channels, one feed and a one-page reply scan per channel, the
fixture makes four history calls and four channel checks. The companion checks
each candidate Slack channel before saving feed metadata and rechecks the live
feed and channel before each posts page. With one selected feed on a single
listing page and one posts page this takes three Tightknit requests and three Slack
requests, including workspace validation for cached authors. Live Events
delivery leaves the companion checks in place and skips the history requests.
With neither history nor the companion, a poll is one empty page with no
requests. Daily refresh also reads users, channels and their membership.

### Signed native webhooks

`POST /webhooks/github/<connectionId>`,
`POST /webhooks/slack/<connectionId>` and `POST /webhooks/discourse/<connectionId>` accept only the corresponding vendor's
signed payloads. Signatures use the connection's own secret; Slack additionally
checks timestamp freshness and requires a matching pinned workspace for data
events. Its signed URL verification challenge works before the workspace is pinned.
Discourse also checks `X-Discourse-Instance` when supplied, retaining that metadata
for replay after signing-secret rotation. Its profile receipts follow the connection's
`includeStaged` and `includeSuspended` settings. GitHub repository deliveries follow
the connection's repository, fork and archive settings. For both providers, an
excluded delivery leaves an ignored receipt with its payload cleared. Inspecting
an older receipt also applies the current selection. Authentication uses the connector's
network-free verifier; provider hydration occurs after the durable acknowledgment.
Authenticated deliveries commit to the inbound log before HTTP 202 acknowledgment.
The worker then resolves GitHub commit authors or Slack public-channel metadata,
maps the payload and ingests it. GitHub's pusher is never substituted for the
commit author. Slack still applies channel selection, archive and deletion policy.
Provider failures are retried by the worker and remain visible in the inbound log.
An accepted webhook can contain message text in the transport log for up to
30 days. The graph keeps activity metadata. The legacy Slack and Discourse
text-storage settings have no effect.

Run a worker to process accepted deliveries, then verify the result:

```sh
ocmgr inbound list --connection <connectionId> --json
ocmgr inbound show <inboundEventId> --json
ocmgr activity --source github --json
ocmgr activity --source slack --json
```

App-creation and OAuth attempts are bound to the initiating owner's session and
workspace, expire after ten minutes, and are single-use. If the browser session
changes, start again. A per-connection claim prevents concurrent app creation;
a process that stops midway releases that claim by expiry.

## The Slack trap, in one paragraph

Slack message weak-reference extraction examines at most the first 64 KiB of
UTF-8 text and drops a token cut off at that boundary. URL references are omitted
for a message if its extracted URL set exceeds 256 entries, any URL exceeds
2 KiB, or their combined length exceeds 64 KiB. Keeping that comparison set
whole prevents a long deep link from becoming a false shortened profile link.
These limits affect optional `xref_mention` extraction only; activity ingestion
and transient message handling continue as usual. Normal messages retain their
email and profile references.

Slack export checkpoints bind the canonical ZIP path, file metadata, ordered file list
and `includeDeleted`, `includeDms` and `teamId` settings. Keep the archive unchanged
throughout a walk. After replacing it or changing these settings, restart with
`ocmgr ingest <connectionId> --cursor null --json`; positioned legacy checkpoints
without this binding also require that restart. Changing `filesPerPage` is safe.
Metadata is checked again before each page returns; this detects ordinary edits,
not adversarial changes that preserve filesystem metadata.

An ordinary Slack export carries no email addresses — 0 of 3,518 identities
across two real communities, and 0 of 750 in a third. A **compliance export**
(Enterprise Grid and Business+ discovery exports) does carry `profile.email`,
and it is read through the same rule as the Web API: an address is verified
only for a signed-in member of the workspace the connection is pinned to (or,
unpinned, the archive's majority team); a Slack Connect member of another
workspace, an invitation nobody accepted and a role mailbox are unverified. The deterministic matching tier is
mostly verified email, so an **export-only install has no deterministic tier**:
every duplicate account goes to the review queue and the auto-link rate the
fixture harness reports does not materialise. If someone reports poor matching
on a Slack-only workspace, check which connector they used before touching a
weight.

Run both together where you can: the export brings years of activity, the API
brings the addresses that tie it to GitHub. They are separate connections with
separate identities, and the matcher joins them.

**Export messages are keyed on the channel id** (`msg:<channel id>:<ts>`, owner
decision CF-iajpjrum (4)), read from `channels.json`, `groups.json` and
`mpims.json`, the way the Web API keys them; the activity still reads
`#<name>`. A channel renamed between two exports is therefore the same channel
and its messages are not imported twice. Exports imported before this keyed
them on the folder name: each activity carries that old key too, and ingest
recognises a row already stored under it and skips it rather than adding a copy,
so re-importing the same archive after upgrading adds nothing. Ingest saves the
recognised name-to-channel-ID evidence in the connection’s store, so later renames
still recognise those rows. It cannot recognise an old name-based row only if
no import after the upgrade saw that old name with its channel ID. Those
historical rows need an explicit old-name-to-ID mapping before a renamed export
can be safely re-imported; automatic historical remapping remains open. The old
rows keep their name-based key (and thread reference), so a thread started before
the upgrade and replied to in a later export is read as two threads. An archive
with no channel lists keeps the folder name as the key.

**Pin both to the workspace id.** Run `ocmgr connection verify <id> --json`
on each connection. The API connector reads `details.teamId` from `auth.test`.
The export infers it from `users.json` only when one `team_id` receives at least
90% of eligible votes: people with a non-empty `team_id`, excluding bots and
Slack Connect members flagged `is_stranger`. People without a `team_id` do not
enter the denominator. `details.teamIdVotes` lists `{teamId, votes}` candidates,
`details.teamIdVoters` is their total, and `details.teamIdMajority` is `0.9`.

When the source identifies a workspace and the connection has no pin, verify
prints the `ocmgr connection update <id> --config '{"teamId":"T..."}'` command
with the IDs filled in. Run it, then verify again: `details.teamIdMatches`
should be `true`. A configured pin that contradicts the token's workspace or
the export's qualifying vote fails verification (`ok:false`,
`details.teamIdMatches:false`) and prints the corrective command. On the API
connector, a wrong pin also classifies the workspace's own members as external,
so their email addresses lose verified status and cannot provide deterministic
email matches. Check the API connection's own result before using an export's
ID there.

An export with no candidate reaching 90% reports `details.teamId:null` and
`details.teamIdMatches:null`, even if a pin is configured. This can happen with
Enterprise Grid exports or archives containing another workspace's guests.
The message includes vote counts, such as `T1 3/4, T2 1/4`. With no eligible
team ID observations, including an empty export, `teamIdVotes` is `[]` and
`teamIdVoters` is `0`; `teamId` and `teamIdMatches` remain `null`. Neither case alone
fails verification. If you know the workspace, pin it manually; otherwise leave
it unpinned. An existing `details.configuredTeamId` is retained and explicitly
acknowledged as unverifiable from that archive. `ok:true` does not confirm it.

With the same correct ID on both connections, the matcher treats them as one
Slack workspace read twice. Same-name pairs still pay the same-source penalty
(ADR 0006, CF-ocwdeuqw), and one address on an account in each counts once
against the "shared mailbox" cap (CF-eyzbelja). Without a pin, backfill cannot
make those cross-connection distinctions; native Slack data webhooks refuse
the delivery until `teamId` is set.

After installing the Slack app, `ocmgr connection verify <id> --json`
reports `details.emailScope`. `false` means `users:read.email` was dropped
during install: the connector will read no addresses at all. The verification
still passes — a workspace may legitimately run without them — but the message
says so loudly.

For a bot token with `history` on and `joinChannels` off, `verify` also reports
`details.historyUnreadable`: the selected public channels the app is not in.
Slack refuses their history (`not_in_channel`), and a poll skips them without
failing, so no message from them is read. Invite the app to each channel, or
enable automatic joining if the token has `channels:join`. Reading public history also needs
`channels:history`. Verification lists missing scopes when Slack supplies its grant list.

To enable automatic joining, run:

```sh
ocmgr connection update <connectionId> --config '{"joinChannels":true}'
```

A message that an app posts with a person's user token carries the app's
`bot_id`, but its `user` is the person. The Web API connector keeps that
message as the person's activity. A message whose `user` is a bot on Slack's
user list is still left out. The export connector still leaves out every
message with a `bot_id`.

## CSV is never trusted (ADR 0008)

A CSV row — and a generic pushed row with unverified fields — is never
auto-linked probabilistically, whatever the score says. Only equality with a
non-role email verified by another source can auto-link under ADR 0008.
Imports populate the review queue
instead. That is deliberate: spreadsheets are where wrong emails and duplicated
people come from, and one bad auto-merge is worse than fifty review items.

Which column means what is not in the connector: it is a YAML mapping in
`packages/connectors/catalogue`, tested by sample rows it carries. So a
migration importer is a mapping, not a connector.
`docs/migration-from-common-room.md` is the worked example.

## What a fragment from `manual`, `enrichment:*` or `api:*` is

Not a connector. `add_identity_fragment` (or `ocmgr members add-fragment`)
records a fact nobody's connector supplies — a title from a call, an address a
provider returned. It becomes an observation on a dedicated identity for that
source, pinned to the member, so its provenance survives every later merge and
split. A fragment may never claim `slack` or `github` as its source: only a
connector may say that.

## Stack Overflow

Before reading answers or comments from a saved page, the connector checks the
questions' current tags in one batch of up to 100 IDs. For answer comments it
also resolves the answers' current question IDs in one batch. Both lookups use
the default metadata filter. Removed or retagged questions outside the selected
tags are skipped. Turning off comments also skips a pending comment page.
See [questions by ID](https://api.stackexchange.com/docs/questions-by-ids) and
[answers by ID](https://api.stackexchange.com/docs/answers-by-ids).

Checkpoints bind the API URL, tag order, starting date and page size. Changing
one during a walk requires an explicit restart:
`ocmgr ingest <connectionId> --cursor null --json`. Older checkpoints without
that scope restart historical collection once, from the first configured tag,
with a warning. Saved question IDs and offsets are discarded; existing activity
deduplicates by source ID. A polling watermark does not shorten this upgrade
restart.

The population is the union of the selected tags: the connector pages each tag independently, reading questions, all answer pages and their comment pages for each question batch. Directed comments use the API’s explicit `reply_to_user`; comments without it do not create a person-to-person edge. People appear through their activity; there is no separate community roster. Public profiles contribute names, avatars, profile URLs and website links; a display name is never treated as a handle. Known GitHub/Twitter profile URLs produce the existing matcher cross-references. No email or question/answer body is stored.

Answers use the provider link when available, otherwise the canonical
`https://stackoverflow.com/a/<answerId>` URL. Reimporting an answer fills a
previously missing link without replacing existing links, changing activity IDs
or sending another activity event.

Comments are on by default (`comments:false` disables them). Each comment
batch checkpoints independently before the post walk advances. Polls revisit
changed questions every 15 minutes and, with comments enabled, the full selected
tag history at least once per daily cycle: comments alone do not reliably update
question activity. The daily sweep reads only comments since its previous start,
with a five-minute overlap, while source IDs deduplicate replayed posts. This
uses more quota than answer-only polling; completing a large sweep can take
longer than a day when the provider defers requests.

An optional [Stack Apps application key](https://stackapps.com/apps/oauth/register) raises the daily quota. No user access token is needed. Verification reports `quota_remaining` and `keyed`. Every response backoff is honoured before the next request, including across page boundaries; exhausted quota stops the run with a retry hint. Questions are ordered by creation time, with `fromdate` persisted in the cursor. Each page contains at most `pageSize` posts and one bounded profile lookup. See the [official API documentation](https://api.stackexchange.com/docs/questions).

```sh
ocmgr connection setup stackoverflow --json
ocmgr connection create --kind stackoverflow --config '{"tags":["typescript"]}' --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr members search --source stackoverflow --json
```

## DEV

Each comment page checks the published article's current organization before
requesting the comment tree. A transferred or unpublished article is skipped.
Reply titles and links come from the current article. See the [Forem published
article contract](https://developers.forem.com/api/v1).

The population is a DEV organization. The connector reads organization members, articles and the article comment trees, with public profiles resolved to stable numeric user IDs. Profiles carry names, handles, avatars and personal/social links; GitHub and Twitter links produce the existing cross-reference observations. Article and comment activity stores the article title and source link, never body HTML. No email is available.

Generate a key at [DEV extensions settings](https://dev.to/settings/extensions). Verification checks `/users/me` as well as the selected organization, so a reachable public organization alone cannot make an invalid key look valid. The client uses the Forem v1 accept header, paces calls at 30/minute and honours 429 retry delays. Member and article pages use `page`/`per_page`. Forem supports positional pagination of comment roots, each with its complete subtree. The connector reads the complete article tree and emits at most `pageSize` comments in numeric ID order, resuming after a stable ID so inserted replies or removed earlier comments cannot shift its position. The upstream response size is still the article's full tree. Checkpoints bind the API base URL, organization and page size; after changing one, restart with `ocmgr ingest <connectionId> --cursor null --json`. Unscoped legacy checkpoints restart at the first member page with a warning, and existing identity and activity IDs deduplicate the replay. Scoped legacy comment offsets restart the current article safely. DEV webhooks are not enabled by this connector. Manual imports and optional daily full reconciliation use the same traversal. `enabled:false` is the default; opt in with `enabled:true` or **Sync daily** in source settings. Each cycle resumes bounded pages and revisits older articles for new replies. Scheduled runs remain history imports, and stable activity IDs prevent duplicate contributions. Disabling daily sync retains history and manual imports. See [Forem API v1](https://developers.forem.com/api/v1).

```sh
ocmgr connection setup dev --json
ocmgr connection create --kind dev --config '{"organization":"my-org"}' --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr members search --source dev --json
```

## Discord

The population is one Discord server. The connector reads human members and their join times, message timestamps/channel names from accessible text and announcement channels, and active thread titles/creation times. Message activity is enabled by default for counts and last-seen; set `messages:false` to omit it. The payload contains a reaction count, not individual reaction actors. Forum (type 15) and media (type 16) channels contribute active and archived thread messages, rather than a message stream on the forum parent. Thread discovery emits `thread_created` for human-owned threads and then pages messages independently, including human replies in bot-owned threads. Only public archives are traversed. Private active threads, private archives, joined-private archives and restricted parent channels are excluded. Channels require everyone-level view and history permissions with no restrictive member or role overwrite; missing visibility metadata excludes collection. Inaccessible archives and message channels produce warnings. Voice activity and direct messages are not read. Bot accounts are excluded, including thread owners checked through the user API. Active threads are emitted in bounded pages using their stable IDs. Profiles contribute usernames, display names and avatars; bots cannot read linked accounts or email, so no GitHub cross-reference is invented.

When the operator configures the instance app, create a connection without a
server ID or token, then open the returned consent link as someone who can
manage the server:

```sh
ocmgr connection create --kind discord --json
ocmgr connection connect <connectionId> --json
ocmgr connection verify <connectionId> --json
```

Discord asks you to choose a server and approve **View Channels** and **Read
Message History** (permissions `66560`, scope `bot`). OCMGR pins the server
confirmed by Discord. No app registration or bot token is needed from the
workspace owner. **Message Content Intent stays off**: OCMGR reads member and
message metadata and discards any content Discord nevertheless returns.
The same flow is available through `POST /v1/connections`,
`POST /v1/connections/{id}/connect` and `POST /v1/connections/{id}/verify`, or the
`create_connection`, `connect_connection` and `verify_connection` MCP tools.

For a customer-owned bot, create a bot in the [Developer Portal](https://discord.com/developers/applications), enable **Server Members Intent**, and install it with View Channels and Read Message History. **Message Content Intent is not required or requested**; content that the API nevertheless returns is discarded. Verification checks member-list access. Inaccessible channels produce an explicit warning and the run continues; other errors stop the run. Member `after` and message `before` cursors survive page boundaries, and retry/reset headers are honoured. See the [official guild API](https://docs.discord.com/developers/resources/guild).

Store the customer bot credential in `discord-credentials.json` as
`{"token":"your-bot-token"}` and protect that file from other users.

```sh
ocmgr connection setup discord --json
ocmgr connection create --kind discord --config '{"app":"customer","guildId":"123456789012345678"}' --secret-file ./discord-credentials.json --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr members search --source discord --json
```

**Operator setup.** Create an application in the Developer Portal, add a bot
with **Public Bot** and **Server Members Intent** on, and leave **Message Content
Intent** off. Register `${OCMGR_PUBLIC_URL}/connect/discord/callback` on its OAuth2
page. Set `OCMGR_DISCORD_APP_ID` to the numeric application ID,
`OCMGR_DISCORD_APP_CLIENT_SECRET` to its client secret and
`OCMGR_DISCORD_APP_BOT_TOKEN` to its bot token. All three are required, alongside
an `OCMGR_AUTH_SECRET` of at least 32 characters. Restart the service and run
`ocmgr doctor --json`. The shared token stays in the instance environment;
the workspace vault stores only installation ownership and a grant bound to
its connection and server. A server can belong to one live connection.

An unverified bot cannot join more than 100 servers. At that scale Discord
verification and approval of the privileged Server Members Intent are required.
The bot's global limit is 50 requests per second across servers: clients in one
process share pacing, and all clients honor Discord's global 429 retry delay.

If the bot is kicked, the next guild access probe marks the connection
`needs_reauth` and releases its server claim. Use Connect to add it again.
There is no connection-delete operation, so deletion-triggered claim release
and bot removal are not implemented.

## Meetup

Each RSVP page reads the event's current group before requesting the attendee
list. The RSVP response includes the event ID, group, title and link, so a
group change during the read also skips that event and its attendees. See the
[event query in Meetup's GraphQL guide](https://www.meetup.com/graphql/guide/).

The population is one group. GraphQL reads memberships, available events with their hosts, and each event's paginated RSVPs. Member profiles contribute names and photos, never email or a fabricated handle. Activities carry event titles and links; no descriptions, answers to registration questions or message text are requested. Hosts count as `event_hosted` only once the event date has passed. An RSVP without a source timestamp contributes its member but no invented activity time.

**Unverified against the live API.** Cursor and parsing behavior are validated against the in-process fake server. Meetup requires an approved OAuth client, and restricted fields require Pro access; an ordinary account may not qualify. Apply through [Meetup OAuth clients](https://www.meetup.com/graphql/oauth/list/) before connecting. `ocmgr connect meetup` uses the vault-backed OAuth flow and callback `/connect/meetup/callback`; a pasted access token in `MEETUP_ACCESS_TOKEN` remains available. Verification probes membership access as well as the current user and group. Access failures stop the run with a setup hint. Pages use GraphQL `after` cursors, with at most 50 records per call. Checkpoints bind the API base URL and group `urlname`; after changing either, restart with `ocmgr ingest <connectionId> --cursor null --json`. Unscoped legacy checkpoints restart at the first member page with a warning, and stable source IDs deduplicate the replay. Changing `pageSize` preserves the stable GraphQL position. See [Meetup's GraphQL guide](https://www.meetup.com/graphql/guide/).

```sh
ocmgr connection setup meetup --json
ocmgr connection create --kind meetup --config '{"urlname":"my-group"}' --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr members search --source meetup --json
```

The four native connectors above are covered by fake API contract tests and compiled CLI lifecycle tests. No real community import was used to validate them in this change.

## Adding one

The [shared runtime coverage](native-community-connectors.md#existing-connectors-use-the-shared-infrastructure)
explains which existing connectors support optional recurring sync, which remain
explicit imports, and how durable checkpoints and webhook replay apply to each.

Connectors implement the contract in `packages/core/src/connector.ts` and live
under `packages/connectors/*`. Each declares a setup descriptor — inputs, human
steps as `{human_url, what_to_say}`, and a verification call — which is what
`ocmgr connection setup <kind>` prints. See ADR 0005.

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
Never enable it on a multi-tenant instance: a workspace owner can point a
connector at a server they control and receive the instance's credential.
`ocmgr doctor` warns about ignored environment credentials and about enabling
this flag with more than one workspace.

Declare an `env:` fallback only when a human will plausibly run that connector
from a terminal before there is a workspace to store anything in.

### Generic push and receive

Create a source and store its webhook secret in the vault:

```sh
ocmgr connection create --kind generic --config '{}' --secret secret=$(openssl rand -hex 32) --json
ocmgr connection verify <connectionId> --json
ocmgr sources push <connectionId> --file people.json --json
ocmgr inbound list --connection <connectionId> --json
ocmgr inbound show <inboundEventId> --json
ocmgr inbound replay <inboundEventId> --json
ocmgr connection show <connectionId> --json
```

`people.json` uses the shipped `generic-users-activities` catalogue mapping:

```json
{"users":[{"id":"ada","email":"ada@example.org","name":"Ada"}],"activities":[{"id":"joined-ada","userId":"ada","type":"joined","occurredAt":"2026-09-01T12:00:00Z"}]}
```

An activity may carry a `threadId` (activities sharing one are one thread) and
a `title`: a short label such as the topic's title, at most 200 characters, stored
as the activity's title for Title contains, routing cards and Needs a reply. It is
the same `ActivityTitle` schema as the Manual source's, so a longer one refuses the
push with `activities[N].title: …` and stores nothing. Never put message text in
it (ADR 0007); `text` is read once and not stored (ADR 0037, amended 2026-11-07).

An `event_registered` or `event_attended` activity can also carry an `event`
object: `{"id":"workshop-1","name":"Community workshop","startsAt":"2026-12-09T00:00:00Z","capacity":20}`.
The standard generic connector validates this metadata and upserts one community
event per id, with unknown venue and cancellation status. Its activities share
`generic:event:<id>` as their thread reference, so a query joining
`analytics.events` to `analytics.activity` on `thread_id` counts registrations
and attendance. Push the same payload again to verify deduplication: the event
and source activity ids remain the same. Capacity stays in the transport
payload; it is not a column on `analytics.events`. This does not create Circle
attendance confirmations for `list_event_attendance`.

An activity may carry the UTMs and click token your own sign-up form kept, as
one `attribution` object (ADR 0046). It is read and stored only while
`OCMGR_LINKS=on`, and it is how a conversion on your own site is tied to a
tracked link:

```json
{"activities":[{"id":"signup-ada","userId":"ada","type":"joined_community","occurredAt":"2026-11-02T12:00:00Z","attribution":{"version":1,"utmSource":"newsletter","utmMedium":"email","utmCampaign":"october","utmContent":"october.k7m2p9q","clickToken":"AbCdEfGhIjKlMnOp"}}]}
```

The object takes `version` (1), `utmSource`, `utmMedium`, `utmCampaign`,
`utmContent`, `utmTerm`, `clickToken` (the 16-character `oc_click` value) and
`referrerHost` (a host name only), and nothing else. Whatever does not conform is
dropped and the activity is kept: a landing URL, an ad-click id, any other key, an
untrimmed or over-long value, an email address, or an object that isn't version 1,
so a key of your own that happens to be called `attribution` costs you nothing.

API-key clients may POST this JSON directly to `/v1/sources/<connectionId>/push`.
A push is history for tag-filtered routing unless it says it is live: add
`--live` (or `?live=true` on the REST route) when the payload is activity
happening now ([routing](routing.md#activity-thread-labels)). A delivery to
`/webhooks/generic/<connectionId>` is the source's own and is always live.
On a hosted instance a pushed or webhook-delivered row counts as incoming usage
from the first event, with no free initial window: bulk-load history with CSV,
not the push endpoint (ADR 0034, [billing](billing.md)).
Vendors send to `/webhooks/generic/<connectionId>` with
`x-ocmgr-signature: sha256=<hex HMAC-SHA256 of the exact body>`.
Set `signature` in connection config to change the header, prefix or encoding.
A vendor unable to sign can use `/webhooks/generic/<connectionId>/<secret>`;
treat that URL as a credential. That route takes a matching path secret in
place of the signature, for a signed source too, so it is refused (`404`) for
any source whose secret is shorter than 32 characters: give such a vendor
`openssl rand -hex 32` as the secret, or have it sign. A signed source with a
shorter, vendor-issued key keeps working at `/webhooks/generic/<connectionId>`,
and `setup status` says its secret URL is refused. OCMGR masks its secret
segment in request logs; configure any upstream proxy to do the same. With `"signature":{"algorithm":"none"}`
that URL is the only proof a delivery carries, so its secret must be at least 32
characters (`openssl rand -hex 32`): a shorter one is refused when it is stored
or when the config switches to `none`, reported by `connection verify` and
`setup status`, and a delivery carrying it is refused with `404` and marks the
connection's last verify failed, as for a piece's gateway secret.

All bodies are bounded at 1 MiB and share the intake deadline with slot waits
and database work (`OCMGR_INTAKE_DB_RETRY_MS`: 6 seconds by default, at most 8,
or 2.5 for Slack). A larger body gets HTTP 413; an exhausted deadline gets
HTTP 503 with `Retry-After`. The public waitlist
receiver has a 4 KiB ceiling. Generic, piece, native and instance-app receivers
read the body before opening a database transaction. Validated authentication
precedes durable storage. Before verification only the client IP budget is
charged; verified deliveries to a connection also use its budget, and
provider-signed instance-app routes carry none. Each API process admits 64
requests still receiving a body (8 per client address), then lets received
webhooks wait in order for its webhook database slots (by default the pool
size minus 2 with a floor of 2, always below the pool size). Limits are configurable (`OCMGR_WEBHOOK_*`, see
`deploy/.env.example`); lower `serve --rate-limit` values can reduce the
receiving ceiling. HTTP 429 includes `Retry-After`.
The response is HTTP 202 with `{inbound_event_id,duplicate}`; the worker handles
mapping, ingestion and downstream routing. The minute recovery sweep picks up
receipts missed when the queue was unavailable. When the database itself is
busy (a deadlock, a lock or statement timeout, no free connection), the
delivery stays `received`. The worker schedules up to six retries. The first
becomes eligible after 15–30 seconds. The delay doubles with jitter and is
capped at eight minutes. The minute recovery sweep picks up eligible receipts.
If the last retry also encounters contention, the delivery becomes `failed`.
Source-state conflicts and busy-database errors share this retry count. If the
database cannot record the deferral, the queue and recovery sweep can pick up
the outstanding receipt. A failed delivery stays visible
for inspection and explicit replay. Run `serve --embedded-worker` or `worker`
to process accepted requests.

Mappings reuse the CSV catalogue vocabulary with `format: json`, RFC 6901
`records` pointers, relative `selectors` for fields, and tested samples.
Use a shipped mapping ID or an inline mapping in `config.mapping`.
A mapping, stream or column carrying a key the schema does not know is
refused with its path (`streams.rows.columns.email: Unrecognized key "mapp"`)
rather than ignored, so a misspelling fails at `connection create` instead of
mapping nothing. An inline mapping already stored was saved after validation
and carries no unknown keys; a hand-written CSV mapping file with one fails to
load until the key is corrected.
Older inline generic mappings could attach a tag literally named `tags` instead
of the mapped values. The mapper is corrected, but existing labels are retained:
`tags` can also be an intentional label. Inspect it with
`ocmgr tags list --query tags --json` and inspect affected members with
`ocmgr members show <memberId> --json`. After confirming a membership came from
the old mapping, remove only that membership with
`ocmgr tags remove <memberId> tags --json`. If every use of the label is unwanted,
`ocmgr tags delete tags --json` removes the label through the normal audited
label operation. Correct the mapping and submit a new delivery to apply the
intended values; an identical push body is deduplicated and will not reapply them.

`config.dedupeKey` selects an event identifier by JSON pointer; otherwise a
mapping may name `delivery_id_header`, falling back to SHA-256 of the body.
Over `POST /v1/sources/{id}/push` as on the webhook path, a body-hash repeat
is a duplicate whatever arrived in between, so an at-least-once sender's late
retry never reverts a newer value. A sender whose identical body means a new
event (a value set back to what it was) gives the event an id with
`dedupeKey`.
A mapping's `challenge` pointer echoes a string or number inline and records
an ignored delivery. Invalid signatures and wrong path secrets create no row.

The inbound log retains raw source data for 14 days, including message text
present in a delivery. Normalised activity records retain only the permitted
metadata. Header storage excludes credentials, cookies and signatures.
Inspection returns raw data only when the workspace enables
`privacy.events_include_personal_data`; list responses always omit it.
Discourse personal messages and staff whispers, including likes on those posts,
are discarded at receipt. Slack events explicitly marked private are discarded
at receipt too. When a signed Slack event leaves channel visibility unknown
(as reactions do), inspection withholds its body, including on older receipts.
The worker clears the transport body if Slack confirms the channel is private.
The first sweep after upgrade can expire existing deliveries older than 14 days,
including paused or unresolvable deliveries.
The log is transport storage with a database-enforced expiry, not the
append-only observation history.
Erasure does not wait for that expiry: `redact_member()` nulls the payload of
every delivery it can attribute to the erased member, `ocmgr inbound show`
then reports `"redacted": true` with no payload, and `ocmgr inbound replay`
refuses that delivery. A delivery carrying several people is nulled whole; one
not yet processed cannot be attributed and expires with the sweep, fenced from
ever re-creating the erased member.
Standard generic receipts are attributed by connection and account ID in every
status, including `received` while waiting for a worker. Mixed batches retain only
other accounts' unchanged user and activity records. Processing a later delivery
for an already erased account clears its retained payload records before dispatch;
interrupted cleanup is retried from the receipt's durable effects. Raw bytes and
unknown metadata clear with those records. Receipt, observation and audit rows remain.

Replays append a delivery and preserve its original observation time; they use
the current mapping and normal ingest deduplication. A payload's own
`verified` claims never establish identity. Only an admin setting
`config.trusted: true` makes mapped emails verified, matching the Common Room
compatibility trust dial.

Native GitHub and Slack webhook URLs also return a durable HTTP 202 receipt;
Slack URL challenges still answer inline. Provider API failures now appear in
the inbound log and are retried by the worker. Common Room user/activity pushes
keep their synchronous response fields and are recorded in the same log;
replay preserves their mapping, labels and custom fields.

## Upgrading past the 2026-10-04 bug sweep

Four connector changes in that release. Observations and activity are
append-only, so what was stored before stays as it was; except where a change
says otherwise, each applies to what is read **from then on**:

- **Vanilla and Slack-export addresses are no longer verified by default**
  (Vanilla without `"trustEmailConfirmed": true`; a Slack compliance export for
  anybody but the workspace's own signed-in members). For **Vanilla** this
  applies to every account, including those first ingested before the upgrade:
  observations are never rewritten, but whenever the matcher or the enrichment
  key reader loads them it re-applies the connection's *current*
  `trustEmailConfirmed` to every stored sighting (CF-ukusbtld). An old
  `verified: true` sighting from a connection without it no longer drives the
  deterministic email rule, so such a pair is scored on its remaining
  evidence (usually review) the next time it is scored; links already made are
  not undone. Setting `"trustEmailConfirmed": true` restores the flag. Every
  reader goes by the same rule: matching, enrichment keys, who counts as team,
  segment email-domain filters, what a sink tells a CRM, provenance. For a
  **Slack export** the decision is made per account from fields of the
  archive's `users.json` that an observation does not record, so it cannot be
  re-made from configuration. Instead, on an export connection the newest
  sighting of an address on an account decides: **re-import the archive**
  (`ocmgr ingest <connectionId> --cursor null`) after
  upgrading, and an address the old import verified for somebody who was not
  the workspace's own signed-in member is unverified from then on. Until it is
  re-imported, an export account first ingested before the upgrade keeps the
  `verified: true` sighting it was given then.
- **Date-times with no offset are read as UTC** in catalogue mappings (CSV
  files, Common Room exports). Before, they were read in the importing
  process's own time zone. A file with no activity id column has each activity's id hashed
  from its `occurredAt`, so **re-importing such a file on a host whose zone is
  not UTC** produces new ids and a second copy of every activity. Before
  re-importing an old file there, add an id column, or give the times an
  explicit offset (`2026-06-01T09:00:00+01:00`) matching how they were first
  read.
- **Discourse personal messages** are no longer ingested from webhooks, and their
  text is never re-read for tone. New personal-message receipts store only metadata.
  After an upgrade, inspection hides private bodies in older queued receipts, and
  the worker clears those bodies when it processes them. Personal-message activity that arrived by
  webhook before the upgrade remains: its subject as the activity title (and
  under `analytics.activity.title`), in thread facts, and on any card already
  posted. Such rows are Discourse `topic_created` and `post_created` activity
  whose payload carries no `category_id` (every public topic has a category,
  Uncategorized included). Run the query as the database owner, or another role
  that bypasses row-level security: as `ocmgr_app` with no workspace set it
  returns nothing.

  ```sql
  select a.id, a.type, a.occurred_at, a.thread_ref
  from activity_events a join connections c on c.id = a.connection_id
  where c.kind = 'discourse' and a.type in ('topic_created', 'post_created')
    and a.payload is not null and not (a.payload ? 'category_id');
  ```

  Review those candidates against Discourse before clearing anything: missing
  `category_id` is a legacy-shape indicator, not proof that an arbitrary old
  row is private. Record the confirmed activity UUIDs in the incident record.
  Stop the app and workers for the cleanup so a card cannot be sent between
  inspection and redaction. No connector re-import is needed.

  Save this as `clear-discourse-pms.sql`. Run it through a libpq service as the
  migrating/database-owner login, which must be allowed to `SET ROLE
  ocmgr_redactor`; **the UPDATEs run as `ocmgr_redactor`**, with the workspace
  GUC set. Neither `ocmgr_app` nor `ocmgr_backup` can do this cleanup. The
  script keeps activity, keys and delivery history, and clears values only.

  ```sql
  \set ON_ERROR_STOP on
  begin;
  select set_config('app.workspace_id', :'workspace', true);
  create temporary table pm_cleanup on commit drop as
    select a.id, a.connection_id, a.thread_ref
    from activity_events a join connections c on c.id = a.connection_id
    where a.id = any(string_to_array(:'activity_ids', ',')::uuid[])
      and c.kind = 'discourse'
      and a.type in ('topic_created', 'post_created')
      and a.payload is not null and not (a.payload ? 'category_id');
  -- Record the external copies BEFORE clearing their source values.
  select d.id as delivery_id, d.channel_id, d.slack_ts
    from deliveries d join pm_cleanup p on p.id = d.activity_id
    where d.slack_ts is not null;
  grant select on pm_cleanup to ocmgr_redactor;
  set local role ocmgr_redactor;
  update activity_events a set payload = null, ref = null
    from pm_cleanup p where a.id = p.id;
  update thread_facts f set title = null, url = null, redacted_at = clock_timestamp()
    where exists (select 1 from pm_cleanup p
      where p.connection_id = f.connection_id and p.thread_ref = f.thread_ref);
  update outbound_events e set payload = '{}'::jsonb, redacted_at = clock_timestamp()
    where e.topic = 'activity.created' and exists
      (select 1 from pm_cleanup p where p.id::text = e.payload->>'activity_id');
  insert into audit_events (actor_type, action, subjects)
    select 'user', 'privacy.discourse_pm_cleanup',
      jsonb_build_object('activityIds', coalesce(jsonb_agg(id), '[]'::jsonb)) from pm_cleanup;
  -- Both verification counts must be zero before COMMIT.
  select count(*) = 0 as activities_clear from activity_events a
    join pm_cleanup p on p.id = a.id where a.payload is not null or a.ref is not null
    \gset
  select count(*) = 0 as threads_clear from thread_facts f
    where (f.title is not null or f.url is not null) and exists
      (select 1 from pm_cleanup p where p.connection_id = f.connection_id
        and p.thread_ref = f.thread_ref)
    \gset
  \if :activities_clear
  \else
    rollback;
    do $$ begin raise exception 'PM cleanup verification failed'; end $$;
  \endif
  \if :threads_clear
  \else
    rollback;
    do $$ begin raise exception 'PM cleanup verification failed'; end $$;
  \endif
  commit;
  ```

  ```sh
  psql service=ocmgr_maintenance -X -v workspace=WORKSPACE_UUID \
    -v activity_ids=CONFIRMED_UUID_1,CONFIRMED_UUID_2 -f clear-discourse-pms.sql
  ```

  Check the emitted delivery handles in Slack and have a channel administrator
  remove the old cards; database redaction cannot edit Slack's retained copy.
  Verify each message is gone in Slack before resuming routing. If events were
  already published, ask each subscriber to remove its copy too: clearing the
  local event does not recall the delivery service's body. Re-run the initial
  candidate query for the reviewed IDs: it must return no rows; the script's
  verification also checks thread titles and URLs. Retain the audit id and
  external cleanup evidence with the incident. Restart the app and workers
  only after those checks. This is cleanup of confirmed pre-fix PM metadata,
  not an erasure of every person who participated.
- **Flarum private discussions** (FoF Byobu) are skipped from the next walk on;
  ones a walk imported before the upgrade remain, like the Discourse rows above.

## Native community platforms

See [native community connector setup and coverage](native-community-connectors.md)
for Vanilla, Bevy, Gainsight Customer Communities and Gradual. Bevy remains disabled
by default until its tenant endpoint contract is validated; connector registration
alone is not a claim of Common Room parity.

## Bettermode, Circle, Flarum and Verint Community

These native adapters use the same connection setup, vault, durable ingest and
CLI/REST/MCP paths. See [coverage, setup and acceptance gates](community-connectors-wave-two.md).

**Prior Bettermode erasures (CF-wncgxjvu).** Before the 2026-10-08 fix, erasing
a root author could leave that post's slug in other people's reply URLs and
their retained outbound events. The root's external activity id is a hash;
its original `payload.postId` was already cleared, so repeating erasure cannot
recover the attribution. Privacy operators must reconcile affected root post
ids from the source or their request ledger and arrange reviewed cleanup of
those replies and delivered copies. Do not treat a repeated erasure as proof
that these historical slugs have gone.

### Role-address policy

CSV role emails remain observations, always unverified; they never supply a matching email key. Personal plus-addresses remain usable.

<!-- role-addresses:start -->
| Rule | Values |
|---|---|
| Local parts (case folded; punctuation and role plus-tags recognised) | `info`, `support`, `admin`, `administrator`, `hello`, `hi`, `team`, `noreply`, `no-reply`, `no_reply`, `donotreply`, `do-not-reply`, `do_not_reply`, `sales`, `billing`, `contact`, `security`, `abuse`, `postmaster`, `webmaster`, `hostmaster`, `root`, `help`, `helpdesk`, `marketing`, `press`, `careers`, `jobs`, `hr`, `legal`, `privacy`, `dev`, `devops`, `ops`, `it`, `mail`, `office`, `newsletter`, `newsletters`, `notifications`, `notification`, `alerts`, `alert`, `bot`, `bots`, `feedback`, `community`, `partners`, `partnerships`, `accounts`, `accounting`, `finance`, `invoices`, `orders`, `service`, `services`, `enquiries`, `inquiries`, `media`, `news`, `subscribe`, `unsubscribe`, `test`, `testing`, `example`, `user`, `username`, `email`, `mailer-daemon`, `system`, `automation`, `ci`, `build`, `deploy`, `github-actions`, `dependabot`, `renovate`, `devrel` |
| Local-part patterns | `^(no\|do)(not)?reply`, `^(no\|do)-?not-?reply` |
| Domain patterns | `noreply`, `no-reply` |
<!-- role-addresses:end -->

## Staging CSV and Slack exports

For REST and hosted MCP, put the CSV file or directory, Slack export ZIP, and
any custom CSV `catalogueDir` beneath `OCMGR_IMPORT_DIR/<workspaceId>`. The base defaults to
`$OCMGR_DATA_DIR/imports` when `OCMGR_DATA_DIR` is set, otherwise `/data/imports`.
For example, create the directory with `mkdir -p /data/imports/<workspaceId>` and copy the
export to `/data/imports/<workspaceId>/contacts.csv` or `/data/imports/<workspaceId>/slack.zip` on the server.
Use that server path in the connection's `path` input. The browser does not
upload files. Paths outside the directory, symlinks leading outside it, and
the root itself are refused before reading; stored connections are checked
again at verification, discovery and queued backfill. Browser CSV batches also recheck the stored custom catalogue and its YAML entries before mapping rows. Slack analytics file imports follow the same workspace boundary. Move existing staged files into the workspace subdirectory and update connection paths before retrying served imports. CLI commands and local stdio MCP retain
unrestricted operator paths.

A CSV row may have at most 512 columns unless the operator sets
`OCMGR_CSV_MAX_COLUMNS` (an integer up to 16,384) for a wider CRM export; each
record is still limited to 1 MiB. A Slack export entry (`users.json` included)
may decompress to at most 64 MiB, and the archive may hold at most 100,000
entries; `OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES` and
`OCMGR_SLACK_EXPORT_MAX_ENTRIES` raise them. Do not split an export across two
`slack-export` connections, which counts everyone in both halves twice; a
workspace too large for one export belongs on the Slack Web API connector.
The "Import and provider response budgets" section of
[hosting.md](hosting.md) lists every limit.

## Review CSV column proposals

CSV detection proposes a catalogue mapping and a field for every header. Exact
aliases (including case, punctuation and whitespace normalization) score 1;
a small synonym table scores 0.95; other spellings use trigram similarity with
a 0.65 minimum. The overall confidence is the mean across all headers,
including unmapped headers at 0. A proposal needs at least 0.60 confidence,
a usable key column and the stream's detection requirements. Activity streams
also need a timestamp. Exclusion headers still prevent one export shape from
claiming another. These scores describe header similarity, not identity evidence.

Preview without keeping a connection or importing data:

```sh
ocmgr connection create --kind csv --config '{"path":"/data/contacts.csv"}' --dry-run --json
```

Read `verification.details.files[].proposal`: the mapping, stream, overall
confidence and each column's `header`, catalogue `field`, `how` and `score`.
`field` is a catalogue column ID, preserving that column's transforms, split
rules and derived fields. A null field is unmapped. `files[].columns` reports
the active assignments; `files[].unknown` names headers that remain custom
values. Existing exact-alias imports continue to work; fuzzy assignments stay
inactive until accepted. If confidence is too low or no key can be placed,
no mapping is proposed. Name a mapping and stream and edit a columns plan, or
correct the header row before accepting.

Accept the proposal explicitly:

```sh
ocmgr connection create --kind csv --config '{"path":"/data/contacts.csv","mapping":"auto"}' --json
# Equivalent: --config '{"path":"/data/contacts.csv"}' --mapping auto
ocmgr connection show CONNECTION_ID --json
ocmgr connection verify CONNECTION_ID --json
ocmgr ingest CONNECTION_ID --dry-run --json
ocmgr ingest CONNECTION_ID --json
```

Replace `CONNECTION_ID` with the ID from create. Creation resolves `auto` into
`config.columns`, one plan per file. The `auto` sentinel is not stored. Each
plan has `file` (basename), `mapping`, `stream`, and `assignments`. For example:

```json
{
  "path": "/data/contacts.csv",
  "columns": [{
    "file": "contacts.csv",
    "mapping": "commonroom-upload",
    "stream": "contacts",
    "assignments": [
      {"header":"mail","field":"email","how":"synonym","score":0.95},
      {"header":"Full Nme","field":"full_name","how":"fuzzy","score":0.7}
    ]
  }]
}
```

Use the actual scores returned by the proposal. To change a field, pass the
complete `columns` array to `ocmgr connection update CONNECTION_ID --config
'{"columns":[...]}' --json`. Mark an operator correction with `edited: true`;
the original score remains the detector's evidence, not a new confidence claim.
Set `field: null` to retain a column as custom data. Repeated headers, duplicate
target fields, unknown fields and a plan without a usable key are refused.
Reordering headers is safe. Adding, deleting or renaming a header requires
reviewing a new plan. To explicitly re-detect an existing connection, update
with `{"mapping":"auto","columns":null}`; this replaces the saved plans.
A directory path reads only files directly inside it; subdirectories are not
walked. For exports split into `2026-q1/` and `2026-q2/`, create a connection
for each subdirectory rather than their parent.
A directory acceptance must resolve every file; new files need acceptance too.
When a path change changes the accepted filenames or headers, explicitly accept
fresh plans in the same update (a move with identical filenames and headers can
reuse its existing plans):

```sh
ocmgr connection update CONNECTION_ID --config '{"path":"/data/new-export","mapping":"auto","columns":null}' --json
ocmgr connection verify CONNECTION_ID --json
```

An in-progress CSV cursor belongs to the original files and mapping. After changing
the path, filenames, file contents or mapping, restart with
`ocmgr ingest CONNECTION_ID --cursor null --json`; otherwise resume refuses the
old offset instead of skipping rows in the new input. Older cursors that predate
this binding also require a restart. Page size may change between pages. Keep
the files unchanged throughout a run; file metadata is checked before and after
each page, without hashing the full export on every page.

Preparation reads files before the write transaction opens. If another update
changes the saved config meanwhile, the update returns `CONFLICT`; read the
connection again, review its current settings, and retry.

Verify inspects at most 10,000 data rows per file in one streaming pass. It reports `rowsRead`,
`roleAddresses`, `rowsWithNoUsableKey` and `duplicateExternalIds`, with one-line
`hints`, per-file column reports and totals. Duplicate IDs are counted within
each inspected prefix across page boundaries. `truncated: true` on a file or
the totals means more rows exist, so those counts are lower bounds. This caps
both duplicate-key memory and row mapping work; ingest still reads every row.
Rows in an unmatched file have no usable
mapped key. `connection discover` reads header rows only and reports
`quality: null` for every file: parsing a 200,000-row export is work a
read-scope credential must not be able to spend on demand, and a `null` says
"not measured" where a zero would read as a measurement. These are active-plan counts; proposed fuzzy fields do not change
them. Ingest dry-run includes the same `verification` report; its connector
statistics describe only the requested pages, with duplicate counts bounded
by each page. Neither dry-run writes graph data. Role addresses stay as
unverified observations and cannot identify people. A contact row whose only identifier is a role
mailbox is keyed on a hash of the row, including the cells no column claimed,
so changing such a row may create a new source identity; supply stable
identifiers for recurring imports. Every other row-hash contact keeps the id it
already had, so upgrading does not re-key identities an earlier import created.
An **activity** row whose only actor is a role mailbox is dropped, because its
stream declares `fallback: drop` and a message nobody can be attributed to is
neither one member nor a new member per message; `rowsWithNoUsableKey` counts
it, and supplying a contact id imports it.

The web **Import CSV** screen reads only the header locally, shows this same
proposal with per-column confidence, and lets you choose fields before using
**Use suggested mapping**. Acceptance prepares the commands above with the
edited plans embedded in config. Set the path on the machine running OCMGR;
the browser does not upload the file. Editing the file, path or mapping revokes
the prepared acceptance. REST and MCP use the same connection config through
`create_connection`, `update_connection`, `get_connection` and
`verify_connection`; no separate upload or preview API is needed.

## Mapping resource limits

JSON deliveries and CSV pages share a mapping budget: 16 MiB of processed
string bytes and 50,000 charged values, plus 256 values and eight times its own
input bytes for every record the page reads, with a per-record ceiling of 8 MiB
and 8,192 values. The page allowance grows with the page, so the default
5,000-row CSV page and a 5,000-record push of an ordinary mapping fit, while a
full page whose every row fans out into hundreds of values is still refused.
Intermediate split tokens, transformed values, rejected values,
fragments and labels all count; these are work limits, not just input file
sizes. Repeated reads of one JSON pointer or CSV cell count separately. Array
joins and derived fields are checked before concatenation, and multi-value
cells are scanned without allocating an unbounded split array.
Hash inputs and repeated identity, actor, deduplication and exclusion selectors
also count. Deduplication hashes are streamed with their original separators,
so mappings within the limits keep their existing identity and deduplication keys.

A mapping may contain at most 16 streams; each stream may contain 128 columns
and 64 derived fields, with at most 32 operands in a derived join. Reference,
exclusion and alias lists have at most 128 entries. Column identifiers have at
most 128 characters and header aliases have at most 512. The shared schema
enforces these limits for inline and catalogue mappings alike.

Exceeding a budget rejects the delivery or page; it never silently drops
values. Split a large JSON delivery, lower CSV `rowsPerPage`, or simplify the
mapping and oversized multi-value cells, then retry. CSV verification discards
mapped output after each inspected record and separately bounds its retained
unique-ID set to 16 MiB; oversized individual records must be simplified.

## Catalogue categories

`ocmgr connection kinds --json` (or `GET /v1/connectors`) lists these six registry categories. Synthetic fixture kinds are excluded from the installable picker.

| Category | Count | Kinds |
|---|---:|---|
| `community` | 18 | Slack app, Slack export, Discourse, Discord, Circle, Bettermode, Higher Logic Vanilla, Flarum, Verint, Bevy, Meetup, Luma, Gainsight Communities, Gradual, Zoom, Calendly, YouTube, Reddit |
| `developer` | 3 | GitHub, DEV, Stack Overflow |
| `data` | 5 | CSV, Webhooks and push (generic), Common Room, Typeform, PostHog |
| `enrichment` | 1 | BYO enrichment provider |
| `crm-warehouse` | 7 | HubSpot; Salesforce, Snowflake, Postgres, S3, Google Sheets and BigQuery write only |
| `analytics` | 4 | Amplitude, Segment, Mixpanel and PostHog analytics write only |

The web app's source picker and Sources page show only kinds something is read
from. Every `direction: sink` kind (all of `analytics`, and Salesforce,
Snowflake, Postgres, S3, Google Sheets and BigQuery) is a destination: it is
connected from Settings → Destinations (the sink form's **Connect** link, at
`/settings/destinations/connect/<kind>`), and its connection page lives at
`/settings/destinations/connections/<id>`. HubSpot reads and writes, so it is
on both. The API, CLI and MCP catalogue still list every kind, with `direction`
saying which is which.

`ocmgr connection setup <kind> --json` (`describe_connector`, `GET /v1/connectors/{kind}`) returns the rendered inputs, human steps and verification description. Secret inputs are names and labels only.

### Private-network egress

`OCMGR_EGRESS_PRIVATE=deny` rejects private, loopback, link-local and unresolved
connection base URLs at create, update and verify. It is the default with
`OCMGR_HOSTED=1`; self-host defaults to `allow`, including private integrations.
Set `allow` or `deny` in the operator environment and restart API and workers;
tenants cannot override it. `ocmgr doctor --json` reports `egress_private`.
Discourse requires an HTTPS forum URL to send its admin key under `deny`.
Update an older HTTP forum URL to its HTTPS address before resuming the connection.
Enrichment MCP and piece fetch requests under `deny` pin checked DNS answers and
reject redirects. Bettermode and Circle use fixed vendor origins; generic intake
has no outbound base URL. Native connector validation is an admission check,
not network isolation. Pieces using raw sockets require an operator-provisioned
network boundary; the fetch wrapper cannot sandbox arbitrary JavaScript.

Webhook ingress uses per-client and per-connection token buckets before reading
a body, credentials or the database. The budget is ten times `serve --rate-limit`
over `--rate-interval` (defaults: 6,000 requests/minute). In-flight work is capped
at 64 requests per process and eight per connection; lowering `--rate-limit`
below those ceilings lowers the caps too. A 429 includes `Retry-After` so providers
can retry. Client addresses follow `OCMGR_TRUST_PROXY`, as on authenticated routes.


## Luma

A native calendar connection with a vault-only `apiKey`; no environment fallback.
API access needs Luma Plus. The [public contract](https://public-api.luma.com/openapi.json)
was re-read on 2026-10-31; live and simulated coverage is listed below.

```sh
ocmgr connection setup luma --json
ocmgr connection create --kind luma --config '{"since":"2024-09-30","trustEmails":false}' --json
# Store apiKey through the source setup form's secret input, then:
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr members search --source luma --json
```

Polling runs every 30 minutes, from `since` (two years back by default) through
90 days ahead. Each event batch and guest page is resumable. Registered and
checked-in passes retain separate per-event watermarks; timestamp ties replay
safely. Online attendance scans the unchecked tail too: the API cannot sort
by join-link time, so stopping that pass early would miss later link clicks.
Guest lists are re-read only while an event can still change: until 14 days
after it ends, plus one complete pass after that. A settled event's row is still
upserted on every poll (a rename is seen), and moving it later makes it live
again; `stats.settledEvents` counts the events a page skipped. A late check-in
after that window reaches the graph through the webhook, not the poll.
If a pass straddles the cutoff, the next poll reads the roster again. On upgrade
from completion-time watermarks, an interrupted poll finishes its saved page walk
and the next fresh listing rechecks all rosters in the configured window once.
The connection's durable state stays bounded (it is refused past 1 MB), however
far back `since` is fixed: each walk that completes from the top of the listing
records the start it listed from and when it began, and every event that
started after the one and had settled by the other needs no mark at all. Marks
are kept only for events that can still change, or that settled since the last
completed walk began: a settled event keeps one completion mark instead of
three. A completed walk drops marks for events that disappeared from the
listing, including on a calendar with a fixed historical start date. If an
event returns, its guest list can be read again from the beginning.

A walk's coverage is trusted only once the next walk lists the same settled
events (a count and a hash of their ids, CF-sujkbaby); until then it stands
provisionally, and a mismatch drops all coverage, including older trusted
coverage, so the walk after re-reads every settled event's guest list. A newly
listed historical event may fall inside an older trusted band (CF-rpuwhfpo).
A roster that returned 404 or 410 is left out of the digest. If the next
listing still includes that event, a subsequent walk retries its roster.
The first fresh walk after upgrading from a listing-only digest rechecks
settled events in the configured window.
Two limits remain
(CF-whpfszti). An event both walks miss (created mid-walk and moved again) is
counted as covered. And on a calendar whose settled past changes between every
pair of walks (an event listed twice across a page boundary each time, events
added to or removed from past dates every half hour) no coverage is ever
trusted: every other poll re-reads every settled guest list within the
listing window. Settled-event guest reads on
alternate polls (`stats.settledEvents` near zero on those pages) are the sign;
a narrower `since` bounds the cost. Promoting the part of a band both walks
agree on, by month, would end it, and is not built.

Cancellation is not in that state. Luma's listing does not say an event was
cancelled; only the `event.canceled` webhook does. So the stored
`community_events` row is the record of it (CF-ysvchbjy): a listing, a late
`event.updated` or a guest webhook carrying the event sends it as not known to
be cancelled, and the upsert keeps a stored `cancelled`. Widening `since`
backwards, or re-listing years of events, cannot bring a cancelled event back
as scheduled, and nothing about cancellations grows with the calendar's
history. A store written before this change still holding
`luma:cancelled-events`, `luma:cancelled-archive` or `luma:cancelled-floor`
loses them on its next page or webhook; the rows already say which events were
cancelled, and the listing no longer stops at the old floor.

`event_registered` uses the source's registration time. `event_attended` uses
the earliest ticket check-in (`attendance_basis: checked_in`), otherwise the
first virtual join-link click (`joined_link`), which is a proxy for attendance.
Invitations without registration times are not registrations. A declined guest
in polling does not supply a cancellation timestamp, so none is invented.
Each registration is keyed by the guest and Luma's `registered_at`
(`guest:<id>:<registered_at>:registered`), and a cancellation by the
registration it cancels (`…:cancelled`). Different source timestamps retain
separate occurrences. Live acceptance on 2026-10-31 found that cancellation
followed by re-registration can preserve both guest ID and `registered_at`.
That resumed registration currently deduplicates into the original row; do not
interpret activity history as a current guest roster (CF-prfohysb).
The published guest payload has no occurrence/update timestamp. An unsigned
`Webhook-Id`, send time, or arrival order cannot safely establish a new
registration, and fetching current approval status cannot reconstruct its history.
For current status, read the event's roster directly through discovery:

```sh
ocmgr connection discover <id> --resource-id <luma-event-id> --json
ocmgr connection discover <id> --resource-id <luma-event-id> --cursor '<nextCursor>' --json
```

The equivalent REST request is `GET /v1/connections/{id}/discover?resource_id=<event-id>`
with optional `cursor`; MCP uses `list_discovered_targets` with `connection_id`,
`resource_id` and optional `cursor`. `details.roster` holds `observedAt`, the
provider's current guest statuses, guest/user IDs and original registration,
earliest check-in and join-link timestamps. `observedAt` dates the read, never a
registration transition. Follow `nextCursor` until null, including an empty page:
unanswered invitations are omitted, but pagination follows the provider's full
list. Each response defaults to the connection’s page size (at most 100).
For Luma event rosters only, CLI `--page-size`, REST/MCP `page_size`, and the
web roster’s **Rows per page** override the read size (1–100) without changing
source configuration or import checkpoints. Other connectors reject this option.
Keep the same size across cursor pages; changing it in the UI clears the old cursor.
Pages are separate reads, not an atomic snapshot; restart from the first page
when a roster is changing. The event must belong to this API key's calendar and
have manage access. Profile fields, registration answers, QR codes and payment
data are omitted. This read writes no identities, activity or checkpoint and
is not a persisted attendance roster or a substitute for erasure of provider
records. A provider error fails the read rather than returning an empty roster.

Poll and webhook timestamps normalise to UTC milliseconds. Live fixtures had
matching precision and repeated imports added no duplicate registrations.
Attendance remains one `guest:<id>:attended` per guest per event.

Email fragments default to unverified. `trustEmails: true` verifies only guests
with a Luma account ID and no invitation time; host-added guests remain
unverified. With the default, registrants may stay separate from their Slack
accounts or require human review. No phone, wallet, registration answers,
marketing attribution, ticket amounts or event descriptions enter the graph.
Event metadata updates on reschedule and rename; personal activities stay
append-only. Event and guest webhooks can carry an older event snapshot,
so the authenticated worker checks `/v1/calendars/get` and `/v1/events/get`
for each supported delivery, including durable replay. It refreshes metadata only
when the event belongs to the key's calendar and the key has manage access.
A missing or transferred event still contributes the signed guest occurrence.
An explicit `event.canceled` still marks the event cancelled,
preserving existing metadata; a first-seen cancelled event uses the supplied
last-known fields. Other API failures retain normal retry behavior rather
than falling back to stale data. The event upsert preserves a known
cancellation. This reads current metadata at processing time, not a provider
version history. Read the scorecard through `analytics.events` joined by thread.

An event's venue follows Luma's `location_type`: `offline` is `in_person`,
each documented online platform is `online`, and so is `unknown`, Luma's word
for an online event whose meeting link it does not recognise; `missing` (no
location set) or null is `unknown`, and so is a value Luma has not documented (below). `platform` keeps Luma's word. A row stored earlier with venue
`unknown` for that platform is rewritten by the next poll that lists the event.
A `location_type` Luma has not documented yet does not stop ingestion: its
venue is `unknown` and its platform is Luma's word. A guest `approval_status`
Luma adds later is read the same way, carried as `payload.status` with no
meaning of OCMGR's attached. The field allowlist is unchanged: these are new
values of known fields, not new fields.


Luma also documents [webhook signatures](https://help.luma.com/p/webhooks):
`Webhook-Signature: t=<seconds>,v1=<hex HMAC-SHA256>`, using the full webhook
secret and the signed timestamp plus raw body. Store the provider-issued secret
as `webhookSecret` in this connection's vault. Deliver to
`/webhooks/luma/<connectionId>`; `ocmgr connection webhook <id> --json`
provides the normal gateway setup. Subscribe to `event.created`, `event.updated`,
`event.canceled`, `guest.registered`, `guest.updated`, `guest.refunded` and
`ticket.registered`. Missing or incorrect signatures and timestamps outside five
minutes are refused before any write. Unsigned delivery IDs do not affect dedupe.

Guest updates and refunds record `event_registration_cancelled` only when the
guest's status is `declined`, at the original delivery's observed time; replay
retains that time. A partial refund or a refund with tickets still valid does
not imply cancellation, and financial fields are not retained. Event cancellations
remain cancelled across subsequent polling snapshots. Polling continues to
recover registrations and attendance when a delivery is missed. Before durable
intake storage, the same allowlist removes descriptions, registration answers,
phones, wallets and amounts from the authenticated transport payload; its replay
key still hashes the original signed bytes. Calendar subscription payloads are
ignored and their data is not retained.


Live acceptance on 2026-10-31 covered vault setup/verification, empty and repeat
backfills, two private events, physical check-in and online join-link attendance,
metadata edits, signed guest/event cancellations, and durable replay. The cancelled
event stayed cancelled after a completed backfill. Re-registration exposed the
limitation above. Pagination, refunds, unknown statuses, invitation exclusion,
signature failures and provider errors retain simulated coverage only.

### Tightknit companion on Slack

Enable `tightknit: {"enabled": true}` on the existing Slack Web API connection
and store the optional `tightknitApiKey` in its vault. The source setup form
renders “Read Tightknit site posts” and a masked key field; saving clears the
key from the form. `ocmgr connection verify <id> --json` reports
`details.tightknit` with `ok`, the feed count and permissions. With the option
off, Slack verification and ingestion never contact Tightknit. An enabled
option without a key makes no Tightknit requests and reports failed companion
verification; Slack's own verification remains independent.

```sh
ocmgr connection update <slackConnectionId> --config '{"tightknit":{"enabled":true}}' --json
# private JSON file holding only {"tightknitApiKey": "..."}
ocmgr connection update <slackConnectionId> --secret-file /private/path/tightknit.json --json
ocmgr connection verify <slackConnectionId> --json   # details.tightknit.ok is true
ocmgr ingest <slackConnectionId> --json
```

The switch is the nested `tightknit: {"enabled": true}` on every surface: the
CLI's `--config`, `PATCH /v1/connections/{id}`, the `update_connection` and
`create_connection` MCP tools, and the web form, which nests the setup input
named `tightknit.enabled` for you. A dotted setup input name is a path, not a
key: `{"tightknit.enabled": true}` is refused with a `USAGE` error that names
the shape to send, and so is any other key the Slack config does not have,
rather than being dropped while the companion stays off. The update's JSON
shows `config.tightknit` as `{"enabled": true}` when it took.

Each Slack ingest adds a paged Tightknit phase after its own streams. It reads
unarchived feeds newest-first with a per-feed creation-time watermark
(`content_created_at`). The contract does not say which timestamp `newest`
sorts by, so the walk does not stop at the first older post: it stops after a
whole page whose every post is older than the watermark by each of
`created_at`, `content_created_at` and `latest_activity_at` that could be the
sort key. A timestamp the page shows out of order cannot be, and does not
count, so an old post with a reply since the last run does not keep the walk
going. That is correct whichever of the three the sort uses, re-reads a page or
two per feed per run, and the re-read posts are deduplicated by their Slack
message key. That is a poll's pass; a walk's (the first ingest, or an explicit
`--cursor '{"stream":"users"}'`) reads every feed to its end and only moves the
watermarks forward. At the end of each pass the watermark of any feed the pass
did not list (archived, deleted, or its channel no longer read) is dropped, so
the stored marks stay bounded. It reads only
feeds whose Slack channel is one this connection itself reads: public,
unarchived unless `includeArchived`, and inside `channels` when that is set. A
feed backed by a private channel, or by a channel left out of `channels`, is
never requested. Each
pass runs on the Slack connection's own schedule: [Slack polling](#slack-polling)
is what brings a weekend's site posts in before Monday. Only site-authored posts are
emitted, as Slack `message` activities with the same channel/timestamp key and
existing Slack author. The v0 contract encodes message timestamps as numbers;
they are normalized to Slack's six decimal places. No author name or email
fragment is taken from Tightknit. An author's Slack user id the connection has
not read yet (somebody who joined since a poll's once-a-day member refresh) is
read from Slack itself with `users.info`, through the same person filter as
`users.list`, at most 50 per posts page, so a newcomer's first site post is not
skipped for good once the feed's mark has moved past it, and a Slack-authored
post's thread fact resolves its root author for erasure. Null Slack authors,
ids Slack does not know, and missing message timestamps are skipped, with
counts in warnings. Re-ingestion adds no duplicate
activity or identity. The bot filter is unchanged. Body words are transient
only; titles, length and `origin: tightknit_site` are retained.

**Thread facts** (hand-off 27, ADR 0040's 2026-10-03 amendment). Every post the
pass reads, Slack-authored and site-authored alike, also describes its thread:
a `thread_facts` row keyed by the thread ref the Slack connection already
derives for the root (`slack:<channel id>:<message ts>`), holding the post's
title, its Slack permalink, `answer_count` (the post's comment count as
Tightknit reports it), whether an answer is chosen, `origin` (`slack` or
`site`), when it was posted, and the root author's existing Slack identity
(null when the connection does not hold it; a fact never creates one). It is
upserted, so an edited title or a newly chosen answer lands on the next poll. A
site post still yields one activity row and a Slack-authored post still yields
none, so nothing is counted twice. Tightknit gives no time an answer was
chosen: `answered_at` is the post's `latest_activity_at` (else the read time)
when it was **first observed** answered, kept while it stays answered and
cleared if the answer is taken back. A post with no usable message timestamp
cannot be keyed and yields no fact. Erasing the root author nulls the fact's
title and URL for good; a later read of the feed cannot restore them. The
title reaches `list_activity`, the member activity tab, `list_busy_threads`
(with `answered`) and routed cards wherever the thread's root carries none, and
`analytics.threads` (`docs/analytics.md`).

The [public v0 contract](https://api.tightknit.ai/doc) was re-read on 2026-09-30
and tested with an in-process fake; a real key remains an owner validation step.
No site replies, Tightknit events,
webhooks or reader analytics are imported.

## Shared conversation references

Activity's `threadRef` groups a root and its replies within one connection.
A parent-content link is a different fact: it identifies the immediate reply
recipient, which may itself be a reply. The connectors preserve both when the
source provides them.

| Connector | Conversation grouping |
| --- | --- |
| Slack Web API and Slack ZIP | Channel plus root message timestamp |
| GitHub | Repository plus issue, pull request or discussion number |
| Discourse | Topic ID |
| Discord | Native thread ID, including archived public threads; ordinary channel replies resolve to the original message in that channel |
| Bettermode | Original post ID, including nested replies and live reactions to replies |
| Circle | Post ID, including nested comments; `circle:event:<id>` for an event's creation and RSVPs; `circle:chat:<root message id>` for a selected chat root and its replies |
| Flarum and Vanilla | Discussion ID; Vanilla retains it separately from a nested comment's immediate parent |
| Gainsight CC | Public topic ID, shared by replies and answer selections |
| Verint | Forum thread ID |
| Gradual | Forum post ID |
| DEV | Article ID, shared by nested comments |
| Stack Overflow | Question ID, shared by answers and comments on either questions or answers |
| Reddit | Submission fullname (`link_id` for comments), shared at every comment depth |
| YouTube | Video ID (the existing grouping covers all comments on a video) |
| Luma, Zoom and Calendly | Event references group participation and cancellations; these are event groups, not reply conversations |
| Generic, CSV and Common Room | An explicit mapped `thread_ref` takes precedence; grouping depends on supplied source metadata |
| Bevy and Meetup | No conversation/reply stream in the current connectors |
| HubSpot, PostHog, Typeform and enrichment | CRM assertions, product activity/presence, independent form responses or profile enrichment; no reply conversation inferred |
| Salesforce, Snowflake, Postgres, S3 and Google Sheets | Write-only sink connections; no inbound conversations |

Discord and Bettermode ancestor lookups are bounded and stay inside the
connection's source scope. Missing or inaccessible ancestors leave the reference
unknown; they do not turn a reply into an invented root. Discord never follows a
reply reference to another channel or server. Stack Overflow checkpoints written
before the question-ID map was added may lack comment grouping until a fresh walk.

After upgrading, start a fresh backfill with
`ocmgr ingest <connectionId> --cursor null --json` (or the connection's backfill
action). Re-reading an existing activity fills a missing thread reference and its
stored tone reference without changing the original payload, creating another
activity or routing it again. Already populated references are retained. A
webhook-only event needs its original delivery replayed; history that the source
can no longer supply cannot be reconstructed by this repair. No production
history is rewritten automatically at deployment.

### Circle observed live-event attendance

Circle's optional `attendanceEvents` selection holds up to 25 `{eventId, spaceId}`
pairs. Use discovery resource `attendance-events` (bounded pages) to select them.
Each event requires its own Circle **Attended live event** workflow to the prepared
secret URL. Empty selection disables reception. Ordinary imports create known
accounts first; unresolved accounts leave a recoverable intake error for replay.

Confirmations are separate observed facts with `occurredAt: null` and the original
receipt `observedAt`. They do not enter contribution activity, routing or scores.
`list_event_attendance`, `GET /v1/event-attendance` and `ocmgr attendance list`
provide the same bounded member or per-event read. No historical attendance, duration,
all-future-event subscription or recurring-occurrence distinction is inferred.
See ADR 0044.

### Complete observed-attendance exports

`ocmgr attendance list --member <memberId> --json` reads current member history
across collected Circle events and connections. Use `--connection` and `--event`
together to narrow it. `ocmgr attendance export --member <memberId> --format csv --out attendance.csv --json`
streams all pages into a private file. REST and MCP
use `GET /v1/export/event-attendance` and `export_event_attendance`, with admin
access. The export rechecks identity ownership and erasure per page, includes no
email/provider member IDs, and keeps unknown occurrence times null. It reads
OCMGR's existing observations only; it does not provide missing historical or
all-future-event attendance. The ordinary member profile export is unchanged.

### Amplitude (write-only analytics)

`amplitude` uses a reviewed host adapter, version `1.0.0`, without an
Activepieces package or SDK. `connection setup amplitude --json` describes
vault credentials `apiKey` and `secretKey` and `region: us | eu`.
The project secret is used only by the User Privacy API. Verification reads
privacy jobs for today without creating a user. Nothing ingests from this
connection; use the `amplitude` sink mapping for identifies, events and
asynchronous deletion requests. See [Analytics sinks](sinks.md#analytics-amplitude).

### Segment, Mixpanel and PostHog analytics (write-only)

These use the native analytics sink adapters, not Activepieces ingestion.
Run `ocmgr connection setup segment --json`, `ocmgr connection setup mixpanel
--json` or `ocmgr connection setup posthog-analytics --json` for the required
vault inputs. Segment uses `writeKey`, `publicApiToken`, region us/eu and optional
regulationType DELETE_ONLY/DELETE_INTERNAL. Mixpanel uses `projectToken`,
`gdprToken`, region us/eu/in. PostHog Analytics uses `projectApiKey`,
`personalApiKey`, projectId, region us/eu/custom and host for custom only.
There are no environment credential fallbacks. Verify with `ocmgr connection
verify <connectionId> --json`; inspect with `ocmgr connection show
<connectionId> --json`. Then create mappings `segment`, `mixpanel` or `posthog`.

The separate `posthog-analytics` kind avoids conflating capture/deletion keys
with the existing `piece:posthog` ingest connector. All four are added from
Settings → Destinations → Add destination → Analytics, not from Sources. Verification creates no data and only proves the documented
read-only API access. See [analytics sinks](sinks.md#segment-analytics) for
regional hosts, verification limits, group setup, preview and batching.
Email/custom-field erasures wait for admin confirmation; member-ID erasures
run automatically. Confirming asks the selected vendor to delete everything
it holds for this user ID, including your own product data that OCMGR never
sent. Close instead if you only want OCMGR to stop sending.

### BigQuery warehouse (kind `bigquery`)

Write-only reviewed host adapter; no ingestion, piece install or Google SDK.
Run `ocmgr connection setup bigquery --json`, supply `projectId`, `dataset`,
`location` and vaulted `serviceAccountJson`, then use mappings `bigquery`,
`bigquery-organisations`, or `bigquery-activities`. Defaults are
`ocmgr_members`, `ocmgr_organisations`, `ocmgr_activities`; the optional config
keys are `table`, `organisations_table`, `activities_table`. The service
account needs dataset `roles/bigquery.dataEditor` and project
`roles/bigquery.jobUser`. Verify creates missing tables and refuses schema
mismatches, never alters existing ones. [Warehouse activities and Looker
Studio](sinks.md#bigquery-and-looker-studio) has the setup and proof commands.
Snowflake, Postgres and S3 also have `-activities` mappings; Sheets does not.
