# @ocmgr/connector-discourse

The `discourse` connector: a Discourse forum's members, categories, topics,
posts and badges, plus signed webhooks for live updates.

A forum is where a community writes things down about itself, and Discourse's
admin API hands over three things no other source does:

1. **The member list with addresses** — the whole of it, in one paged endpoint.
2. **Free-text profile slots** — a website field, a bio, and whatever profile
   questions the forum added ("GitHub username" is the commonest on a developer
   community). People put their other accounts in these.
3. **`external_ids`** — the provider → uid map of every login provider each
   member signed in with. This is the one worth reaching for the API to get,
   and it is explained below.

## Setting one up

```sh
export DISCOURSE_API_KEY=…            # Admin → Advanced → API keys, User level "All users"
export DISCOURSE_API_USERNAME=system  # the account the key acts as
ocmgr connection setup discourse
ocmgr connection create --kind discourse --config '{"baseUrl":"https://forum.example.com"}'
ocmgr connection verify <connectionId>
ocmgr ingest <connectionId>
```

Current Discourse gives a new key six months unless you choose another value
under Expires. Choose Never, or replace the key before that date: the source
stops working when its key expires.

A Discourse key **impersonates** the username you give it, so `Api-Username` is
not decoration: it decides what every call can see. `verify` reports which of
the two access levels the connection actually has, in `details.adminApi` and
`details.emailAccess`.

Set `baseUrl` to the forum root, including its subdirectory if it has one.
OCMGR displays this URL and uses it in member profile links. Supply the API key
and username through the connection credentials. If an older connection has a
secret in its URL, replace the URL and rotate that secret at the forum.

## Recurring reconciliation and durable webhooks

The connector uses the shared authenticated webhook intake, delivery replay and
queued page machinery. Signature and forum-instance checks run before intake
without network requests. A persisted delivery can replay after secret rotation;
the instance check still runs so a repointed connection cannot apply another
forum's identities. The existing handled event list below remains unchanged.

Recurring reconciliation is **off by default**. Opt in with:

```sh
ocmgr connection update <connectionId> --config '{"enabled":true}' --json
```

With a worker running, this schedules one **complete reconciliation every day**,
using the same resumable member, category/topic and post pages as manual ingest.
It is a full history walk, not incremental polling: an activity-date filter
cannot safely identify edits to a quiet member's profile, and cutting off old
posts would omit profile references or changes the webhook feed missed. Every
page commits independently; stopping and resuming retains the historical cursor.
Existing activity IDs deduplicate repeated records.

The private `discourse:lastCompletedAt` state value is written only after the
last page completes and is operational metadata, not an import date cutoff or
proof that a degraded stream was readable. Existing warnings still identify
unavailable users, restricted categories and profile-call limits. The cadence
does not guarantee completion within a day on a large forum: profile and login
lookups may take one request per member each. Live updates should use webhooks.
Set `enabled:false` to stop recurring reconciliation; manual ingestion and
authenticated webhooks retain their existing behavior.

Hourly presence collection remains a separate opt-in scheduler and checkpoint;
enabling reconciliation does not enable or duplicate that scheduler.

### The two access levels

| | `adminApi: true` (an "All users" key) | `adminApi: false` |
|---|---|---|
| Member list | the whole forum | none — members appear only where they posted |
| Email addresses | yes, `show_emails=true` | none |
| Linked login accounts | yes | none |
| Topics and posts | yes | yes |

Neither is a failure. A read-only key still produces a real graph out of topic
and post authorship; it just has no deterministic tier of its own. `verify`
stays `ok: true` and the message shouts, exactly as the Slack connector does
for a missing `users:read.email`.

## When an address is `verified`

`verified: true` is the flag that lets ADR 0006's deterministic rule link an
identity to another source at 0.99 with no human, so the standard has to be
stated rather than assumed.

**Discourse knows whether an address is confirmed and serialises none of it.**
`User#email_confirmed?` is
`email_tokens.where(email:, confirmed: true).exists? || email_tokens.empty? ||
single_sign_on_record.external_email == email`, and no admin endpoint returns
it. So the rule is built from the two booleans the admin user serialiser does
send:

- **`active`** — Discourse's record that the account was activated. The only
  ordinary way an account becomes active is `User#activate`, which mints a
  signup `EmailToken` and confirms it: somebody followed the link sent to that
  address. Discourse Connect and invitations create accounts active because the
  IdP or the inviter asserted the address, and an admin can click "Activate" for
  the same reason. All three are *the forum asserting the address belongs to
  this account*, which is the standard already applied to a Slack workspace
  address and a GitHub public profile email. `active: false` is decisive the
  other way: the confirmation mail went out and nobody clicked it.
- **`staged`** — disqualifies regardless, and is tested first. A staged user is
  not a member: Discourse invents one when mail arrives from an address that has
  no account (email-in, mailing-list mode), so the row is *an address that
  appeared in a mail header*, with a generated username and no sign-in ever.
  Discourse treats them as a separate class itself —
  `AdminUserListSerializer#include_email?` hands a staged user's address to any
  staff member without `show_emails`, because there is no account whose privacy
  it could be. Staged rows are also frequently `active`, which is why the order
  matters.

Two more never carry it: **role mailboxes** (`info@`, `support@` — shared, so a
deterministic link on one merges everybody who answers it) and **secondary
addresses** (`secondary_emails` is a flat list of strings with no per-address
status, and an admin can add one directly). Secondary addresses are still
emitted, unverified, so they block and score.

**Where this is wrong.** An admin who clicks "Activate" on an account whose
address was never confirmed produces `active: true` on an unproven address. That
is the same exposure Slack's SSO-provisioned branch carries, bounded the same
way: it takes a staff member deliberately vouching for the account. The
alternative — treating every forum address as unverified — is the export-only
Slack outcome, where a workspace has no deterministic tier at all and every
duplicate goes to review.

## Linked login accounts

This is the connector's best signal, and it comes in two shapes that behave very
differently.

### `external_ids` — reliable, and the one that links

`/admin/users/{id}.json` returns `external_ids`, a `{provider: provider_uid}`
map, to any admin key (`AdminDetailedUserSerializer#include_external_ids?` is
`scope.is_admin?`, ungated by anything else).

For **GitHub** the `provider_uid` is the numeric GitHub user id — which is
exactly what our GitHub connector keys its identities on, and which core's
`selfRefs` publishes as `github-id:<id>` for every GitHub identity
(`packages/core/src/blocking.ts`). So the connector emits it in that namespace:

```
external_ids: { "github": "9876543" }   →   xref  github-id:9876543
```

and the pair links through the deterministic `xref` rule with **no email
address and no human**. `packages/engine/test/discourse.test.ts` proves it end
to end against a real Postgres.

Every other provider is scoped as `sso-v2:<provider>:<uid>`:

```
external_ids: { "google_oauth2": "1048" }   →  xref  sso-v2:google_oauth2:1048
single_sign_on_record.external_id: "EMP-4471"
                    →  xref  sso-v2:discourse_connect@forum.example.com:EMP-4471
```

Their uids are numeric too, but our `twitter:` and `linkedin:` namespaces hold
*handles*, and a numeric id there would mean nothing to anyone.

SSO subjects and configured estates preserve their exact case and punctuation.
Each component is URI-encoded separately, so `Acme:EU` is `Acme%3AEU`, and
`AbCd123` and `abcd123` identify different subjects. The provider name alone is
case-insensitive. This follows the case-sensitive subject contract in
[OpenID Connect](https://openid.net/specs/openid-connect-core-1_0.html#IDToken).

Older versions emitted `sso:` references after lowercasing subjects and
slugifying Discourse estates. That lost information cannot be recovered from
the saved observation. Legacy `sso:` references remain in history but contribute
no matching evidence; Discourse, Bevy and Gainsight now emit `sso-v2:`. After
upgrading, re-read affected connections with
`ocmgr ingest <connectionId> --cursor null --json`, allowing the complete backfill
to finish, then run `ocmgr match --all --json`. Fresh observations rebuild their
blocking keys; equal legacy references cannot override distinct corrected ones.
Check that connections sharing an IdP have exactly the same `config.idp`, since
previously equivalent slug spellings are now distinct.

Existing links are preserved. Inspect potentially affected members with
`ocmgr members explain <memberId> --json`; compare the original IdP subjects,
and undo confirmed wrong links with `ocmgr merge undo <linkId> --reason "SSO subject collision" --json`
(add `--force` when `members explain` shows the link as pinned: a pin is a
person's decision, and undoing one needs the reason on the audit row).
Re-ingesting cannot repair previously incorrect merges automatically, and a
source that no longer exposes the original subject cannot restore that evidence.

The provider name is compared **exactly**, both here and for
`associated_accounts`. `github_enterprise` is a self-hosted server with its own
population of logins, and reading it as `github` would mint `github:<login>` for
an account that is not on github.com — which the deterministic rule below would
then link, at 0.99, to whoever holds that login there.

**What an `sso-v2:` ref is worth, precisely.** It meets the same value from any
other forum the person signed into with that account, and since 2026-09-09 that
is a link on its own (ADR 0006 amendment, CF-slkxahzx). `core`'s `selfRefs`
publishes an `sso-v2:` subject as something the account **is** — it is what the
identity provider answered when that account signed in, not a page anyone could
have pasted — so two identities carrying one are a *mutual* claim, and the
deterministic `sso` rule links them at 0.99 with no name, no address and no
human. It needs its own rule because the `xref` rule skips a ref both sides
claim to be. Pinned in `test/linked-login.test.ts`:

| pair sharing only an IdP id | outcome |
|---|---|
| two forums declaring the same `idp` | `deterministic:sso`, `auto` |
| two forums declaring none, or different ones | `ignore` — each forum's ids are its own |
| two forums, one global provider (a Google `sub`) | `deterministic:sso`, `auto` — no declaration needed |
| the same, on a uid under three characters | `ignore` — a per-forum row number, not a subject |
| two forums whose *providers* differ, same uid | `ignore` — the ref is provider-scoped |
| a subject more than two identities claim | `xref` agrees (`sso_subject`), the rule declines |

Until this landed the pair met on `shared_url` at +3.0, which against the −3.5
prior sat under the 0.6 review floor: the id joined the evidence and an operator
never saw the pair. The same series stopped the −1.0 `same_source` penalty
reading `sourceKind` alone: two *different* forums are two populations, and a
pair across them pays nothing **once one thing besides the name agrees** — an
avatar, a handle the name does not predict, a URL, an address (CF-llvvcebh). A
pair whose only agreement is the name still pays it, on two forums as on one,
because that is what a homonym looks like from either side. The `sso` rule above
is deterministic and reaches none of this: it links before any prior is
consulted.

**A Discourse Connect id is only as unique as the IdP behind it**, and that is
not a caveat the rule's own guards can carry. Two forums each running Discourse
Connect against a *different* IdP both number their members from 1, so an
unscoped `sso-v2:discourse_connect:1042` is two different people — and neither
guard sees it: the three-character floor only removes ids under 100, and
`ambiguous_target_n` starts at three identities while a collision between two
forums is exactly two. With two forums of a few thousand members each, nearly
every id above the floor collides.

So the ref leaves this connector **scoped to the estate its uid is unique in**:
`sso-v2:<provider>@<scope>:<uid>`, where the scope is `config.idp` when the
operator named one and the forum's own host when they did not. Nothing in a
Discourse payload says which IdP answered, so the operator says it, once, per
connection:

```sh
ocmgr connection update <connectionId> --config '{"idp":"acme-okta"}'
```

Two forums declaring the same string bridge on the subject alone; two declaring
different strings, or none, never meet. A provider that really is one global
service (`google_oauth2`, `facebook`, `twitter`, `discord`, `linkedin_oidc`,
`microsoft_office365`) keeps the bare ref and bridges with no declaration at
all, because a Google `sub` is the same person everywhere. An unknown provider's
*handle* from `associated_accounts` is always scoped to the forum, never to the
estate: "these two forums share an authenticator" is a statement about logins,
not a promise that two servers of some other software do not share usernames.

A digit-only GitHub login such as `https://github.com/12345` produces
`github-login:12345`. GitHub account ID 12345 produces `github-id:12345`.
Older Discourse versions of this connector stored both as `github:12345` with
the same observation provenance. The matcher skips these ambiguous historical
claims. To recover them, re-read the Discourse connection with
`ocmgr ingest <connectionId> --cursor null --json` and then run
`ocmgr match --all --json`. The backfill appends the typed references still
present at the source. Use the member explanation and undo procedure above to
review links made from the older values.

Older connectors could also extract a GitHub, Twitter or LinkedIn profile from
inside another URL in a bio, from a Markdown link's display text, or from an
unused link definition. They could also record a repository owner as the
member's GitHub login. New imports decode inline and reference link destinations
and retain links to repositories and posts as ordinary URLs. Rebuilding the
blocking keys removes account keys derived from those stored URLs. The matcher
still reads historical observations that stored only a profile claim.
The forum's website, custom fields and bio all produced the same unverified
`xref` observation, and ingestion deduplicated equal values. Even a retained
bio containing the nested URL cannot establish which fields supplied the
claim. Re-reading the connection prevents new nested claims and preserves that
history. For a suspected wrong merge, check the member explanation and the
forum profile, including the website, custom fields and linked accounts.
For a confirmed wrong link, run
`ocmgr merge undo <linkId> --reason "Profile URL was inside another link" --json`.
When the undo separates the accounts, it also prevents that pair linking again.

### `associated_accounts` — richer, and usually absent

`associated_accounts` is `[{name: "github", description: "torvalds"}]`, where the
description is the provider's own human name for the account — a **login** for
GitHub and Twitter, an address for Google. It is the better field, and the
connector reads it whenever it is there.

It usually is not. `AdminUserListSerializer` aliases
`include_associated_accounts?` to `include_email?`, and
`Admin::UsersController#show` never sets `emails_desired` — so on stock Discourse
(checked against v3.1 through main) the field arrives only for a **staged** user
or for the API key's own account. `external_ids` is the field to depend on; this
one is a bonus, and having neither, one or both is fine.

## Streams, and the rate limit that shapes them

An admin API key gets **60 requests a minute** (`max_admin_api_reqs_per_minute`
in Discourse's `discourse_defaults.conf`), per key rather than per endpoint —
the tightest budget of any connector here. The client paces itself to one
request a second rather than sprinting into the limit, and the pacing is shared
across backfill pages, because a fresh client per page would forget it exactly
when a paged walk spends its budget fastest.

Both of Discourse's 429 shapes are handled: the middleware's `text/plain` 429
with `Retry-After` and `Discourse-Rate-Limit-Error-Code`, and
`ApplicationController`'s JSON 429 with `extras.wait_seconds`.

| Stream | Endpoint | Notes |
|---|---|---|
| `users` | `/admin/users/list/active.json?show_emails=true&order=created&asc=true&page=N` | 100 rows a page. Plus `/u/{username}.json` and `/admin/users/{id}.json` per member, each switchable off. |
| `topics` | `/c/{slug}/{id}.json?page=N` per category | Pages on `more_topics_url`, which Discourse only sends when there *is* another page. |
| `posts` | `/posts.json?before=<post id>` | 50 a page, walking backwards by id through the whole forum. |
| `badges` | `/badges.json`, then `/user_badges.json?badge_id=<id>&offset=N` per badge | 96 grants a page. Only badges the forum lists and has granted. Needs a key with Global or Read-only scope. |

`order=created&asc=true` on the member list is not cosmetic. The default order
for that endpoint is `last_seen_at DESC`, which changes *while the walk is
running* — every member who opens the forum jumps to page 1 and pushes somebody
else onto a page already read. Paging on an immutable column is the only way a
multi-page walk sees each member once.

**Live-verified activation coverage (2026-09-13, hosted
`v2026.9.0-latest`).** A newly created, never-activated test account appeared
with `active: false` on page 2 of **all three** lists: `list/active`, `list/all`
and `list/new`, using this connector's `show_emails=true&order=created&asc=true`
parameters. On that version, the `active` path segment does not exclude
unactivated accounts, so a second member stream is unnecessary and the
`not_activated` email verdict is reachable through backfill. Discourse's
`AdminUserIndexQuery` applies activation filtering through the separate
`activation` parameter, which this connector does not send. This evidence
covers the tested version; repeat the account-state comparison when accepting
another supported version (CF-ncnrwumh).

The per-member calls are the expensive part: one `/u/` and one `/admin/users/`
call each, so a 3,000-member forum spends roughly 100 minutes on them at 60
requests a minute. `profiles: false` and `linkedAccounts: false` turn them off;
`linkedAccounts` is the one worth keeping.

### Topics and posts overlap on purpose

A topic's first post *is* the topic, so the post walk emits `post_number === 1`
as `topic:<id>` — the same external id the topic walk mints, and the same one
the `topic_created` webhook mints. Ingest keys activity on
`(connection_id, external_id)`, so the event is stored once however many paths
find it.

### Badges

A grant becomes one `badge_granted` activity, `badge:<id of the grant>`, titled
with the badge's name. It shows in Milestones & events and is not a contribution:
the forum gives most badges by itself, for posts that already count. The post a
badge was granted for is not kept, because it can be a personal message. Taking
a badge back is not imported, so the milestone stays.

### Post text

Not kept on the activity (ADR 0007, and ADR 0038 retired the old `storeText`
opt-in: the setting is still accepted and changes nothing). A webhook record can
hold the post until it expires after 14 days. The post otherwise travels only as a
transient body beside its event, for thread tone when that is switched on. What is kept is
the profile references the text names — as `xref_mention`, never `xref`: a link
in a post is a claim about *whoever is being talked about*, and reading it as a
self-claim merges the poster into their subject (spike report §9a).

### There is no likes backfill

Discourse's only "who liked what" endpoint is `/user_actions.json`, and
`UserActionsController#index` *requires* a `username`. A full likes backfill is
therefore one request per member against a 60-a-minute key, on top of the two
the member already costs. Likes arrive through the `post_liked` webhook
instead.

## Webhooks

Choose a random secret, store it in `DISCOURSE_WEBHOOK_SECRET` and enter the same
value as the webhook's Secret in Discourse. Then run Prepare webhook and copy its
complete private URL into Admin → Advanced → Webhooks as the payload URL. Use
content type `application/json`, with these events ticked: User is created, User
is updated, Topic is created, Post is created, When a user likes a post, and User
badge is granted. Tick **Active** too: a new webhook starts inactive, and
Discourse sends nothing from it until then. The prepared URL contains a separate
connection-specific secret; without either credential the delivery is refused.

Verification is `X-Discourse-Event-Signature: sha256=<hex>`, an HMAC-SHA256 of
the **whole raw body** with no timestamp and no version prefix — unlike Slack's
`v0:{ts}:{body}`. Two consequences:

- **There is no freshness window to enforce.** Discourse signs nothing that
  dates the request, so a captured delivery stays valid and this code cannot
  refuse it on age. What stops a replay is the id scheme: every activity carries
  the same `externalId` its backfill counterpart would (`topic:<id>`,
  `post:<id>`, `like:<post>:<user>`), observations are append-only and keyed on
  their value, and ingest keys activity on `(connection_id, external_id)` — so a
  replay appends nothing.
- `X-Discourse-Event-Id` is returned as `providerEventId` for the
  `inbound_events` dedupe ADR 0021 describes.

**`X-Discourse-Instance` is checked after both credentials**, as defense in
depth. A correct body signature says the sender holds the forum's webhook secret;
the private receiver URL binds it to this connection. The header identifies the
forum for an additional provenance check, and a Discourse identity's external id
is a numeric user id every forum mints from 1. A delivery
from the wrong forum writes *its* user 12 onto *this* forum's user 12 — two
strangers merged into one identity, append-only, with nothing to take it back —
and it does not fail while doing so. Two senders holding one body key is an
ordinary accident: one generated secret pasted into a staging forum as well as
the live one. Their independently prepared receiver URLs prevent one connection
from authenticating to the other. A delivery with **no** such header is allowed,
because the header is not part of the signed material and a proxy that strips
unknown headers would
otherwise fail every delivery, four of which deactivate the webhook.

Handled: `user_created`, `user_updated`, `topic_created`, `post_created`,
`post_liked` (also accepting `like_created` for compatibility) and
`user_badge_granted`, plus the "Ping" button. Badge names come from
`/badges.json`. The list is cached for 15 minutes and refreshed on a miss if
the delivery arrived after the last read. Unlisted badges and grants for which
the forum refuses the list are skipped. Temporary failures are retried
for a day. Anything else acks and does nothing —
Discourse deactivates a webhook after four consecutive 404s or 410s, so an
unrecognised event must never look like a failure.

The user payloads are serialised as the `system` user, who is an admin, so they
carry the email address and the Discourse Connect id that an anonymous
`/u/{username}.json` would not. They do not always carry `active`, though, and
that is not `active: false`: an address on a payload that says nothing about
activation is `unknown_activation` — unverified, like a never-activated one,
but recorded under its own token so the run log does not report a failed
confirmation that never happened. The consequence is that an address first seen
through `user_created` stays unverified until a backfill reads the same row off
the admin list. That is the safe direction and it is asserted, not assumed.

## The CSV export

`packages/connectors/catalogue/discourse-users-export.yaml` maps the file an
admin gets from Admin → Users → Export, for a forum whose API key we do not have.
Its header set is pinned by Discourse's own code (`HEADER_ATTRS_FOR` in
`app/jobs/regular/export_csv_file.rb`), which is unusual for an export and is why
a mapping is worth writing at all. Two of its blocks are conditional — the
Discourse Connect columns and one column per custom user field — so the mapping
is header-driven rather than positional.

ADR 0008 applies: nothing in a file is verified, so an export gives a forum no
deterministic tier even though the same addresses read through the API would.
`ip_address` is dropped deliberately — nothing in the matcher reads one, and
importing it would only widen the erasure surface.

## Configuration

| Key | Default | |
|---|---|---|
| `baseUrl` | — | The forum root. Required. |
| `enabled` | unset (off) | Opt into daily full reconciliation; webhooks/manual ingest are independent. |
| `categories` | every category | Restrict the topic walk (ids or slugs). |
| `topics` / `posts` / `badges` | `true` | Stream switches. `badges` also turns off the badge webhook. |
| `profiles` | `true` | `/u/{username}.json` per member. |
| `linkedAccounts` | `true` | `/admin/users/{id}.json` per member. |
| `maxProfileCalls` / `maxAccountCalls` | `100` | Per backfill page. |
| `storeText` | `false` | Retired (ADR 0038): accepted, changes nothing; post text is not kept on the activity. |
| `includeStaged` | `false` | Staged users are addresses from mail headers, not members. |
| `includeSuspended` | `true` | A suspended member is still a person. |
| `pacing` | `1` | Multiplier on the one-request-a-second interval; `0` disables it. |

Credentials come from the environment in Phase 0: `DISCOURSE_API_KEY`,
`DISCOURSE_API_USERNAME`, and `DISCOURSE_WEBHOOK_SECRET` for webhooks.

## Tests

`pnpm --filter @ocmgr/connector-discourse test`. Everything runs against
recorded JSON fixtures through an injected `fetch`; there is no network and no
real clock anywhere. `packages/engine/test/discourse.test.ts` drives the same
connector through the whole pipeline against a real Postgres.
