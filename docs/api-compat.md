# Common Room API compatibility

OCMGR answers Common Room's **Core API v1** at `/community/v1`, in full, and
their **API v2** at `/api/v2`, partially. If you push into Common Room today from
Zapier, Segment, a workflow tool or your own backend, that integration can point
here instead; if you read from their v2 API, most of what you read is here too,
and the [`/api/v2` section](#apiv2) says exactly which parts are not.

The specification is Common Room's. Its machine-readable shapes, without
their prose, are kept as a test fixture at
`apps/api/test/fixtures/commonroom/core-api-v1.openapi.json` and re-extracted
when it changes. `apps/api/test/compat-contract.test.ts` compiles it with Ajv and checks
both directions on every implemented route — that we accept the request bodies
it documents, and that our responses validate against its response schemas.
One test enumerates every path in it and fails if any of them 404s.

## Migrating

Three lines:

1. Change the base URL from `https://api.commonroom.io/community/v1` to
   `https://<your-ocmgr-host>/community/v1`.
2. Swap the token for an OCMGR API key:
   `ocmgr apikey create --scopes read,write --name "zapier"`.
3. Verify: `curl -H "Authorization: Bearer ocmgr_live_…" \
   "https://<host>/community/v1/members?email=someone@example.com"`.

`GET /community/v1/api-token-status` is the quickest check that the credential
works at all; it answers with the key's id as `jti` and your workspace as
`communityId` / `communityName`.

## What is drop-in

| Endpoint | Notes |
|---|---|
| `GET /api-token-status` | Your key and workspace under their field names. |
| `POST /source/{destinationSourceId}/user` | Every documented field is mapped or kept. 202, idempotent. |
| `POST /source/{destinationSourceId}/activity` | As above, plus the activity. Idempotent on `(activityType, id)` — their documented dedupe key. |
| `GET /activityTypes` | Their documented ids, plus every type your workspace has actually received. |
| `GET /members?email=\|twitter=\|github=\|linkedin=\|discord=` | The documented contact array. |
| `GET /user/{email}` | Their `[{id}]`, with `member_id` beside it (see below). |
| `DELETE /user/{email}` | Erasure. Immediate rather than queued. **Needs an `admin` key.** |
| `GET /members/customFields` | The custom fields your pushes have used. |
| `GET /segments`, `GET /segments/{id}/status` | Your segments, and how many people are in one. |
| `POST /segments/{id}` | Add contacts to a segment by email or social handle. |
| `GET /tags`, `GET /tags/{id}` | Every tag, whether a push, an import or a person made it. |
| `POST /tags`, `POST /tags/{id}`, `DELETE /tags/{id}` | Create, rename and delete. |

Two additions, both safe for an existing client because extra JSON properties
are ignored:

- The `202` responses carry a small body (`{status, memberId, identityId, …}`)
  where the specification documents none, so a migration can be verified in one
  curl.
- Contact objects carry `member_id`, the uuid the rest of OCMGR's API
  accepts. Their contact ids are integers; `GET /user/{email}` still answers
  with an integer `id`, derived deterministically from the uuid so it is stable,
  but nothing takes it back — `member_id` is the one that works.

OCMGR also offers `GET /community/v1/members/ids` for actions that need only
the member ID. Supply one of the same five lookup keys as `GET /members`.
The response is an array of `{member_id}` objects, empty when nobody matches.

## What is partial

**`GET /members` returns more than one contact, sometimes.** Common Room has one
contact per person. OCMGR has a *member* made of identities, and a pushed
email address is an unverified claim, so two accounts asserting the same address
stay two members until somebody decides. The documented response is an array and
we use it. If you were reading `[0]` unconditionally, you were already relying on
a coincidence.

**`common_room_member_url` points at OCMGR.** The field name is theirs and
has to stay for clients that read it; the URL is `<public-url>/members/<id>`.
Set `--public-url` on `ocmgr serve` so it is right.

**Custom fields have ids, and half of them are ours.** Their `id` is a number.
A field a push defined keeps the number you sent (`customFields[].id`), so
`12345` goes in and `12345` comes back. A field an *import* defined has a column
header for a name and no number anywhere, so it answers with a stable fold of
its internal id; `name` is the key in both cases, and it is what to match on.

**Segment ids are integers here and uuids everywhere else.** Same trick as
`member_id`: `GET /segments` answers with their integer `id` and adds
`segment_id`, the uuid the rest of OCMGR accepts. `POST /segments/{id}`
takes either.

**A segment is a saved filter plus a list.** `POST /segments/{id}` adds people
explicitly, and that half is never recomputed away. `GET /segments/{id}/status`
reports both halves: `explicitCount` is who was added, `filterCount` is who the
saved filter matches, `memberCount` is the union. It is never `pending` —
membership is computed when you ask.

**Deleting a tag is a soft delete.** The assignments go; the tag row stays with
`deletedAt` set, which is the field their own response object already has. Every
audit row naming the tag still resolves, and re-creating the name revives the
same tag rather than making a second one.

**`entityTypes` differs between their two APIs.** Core v1 says
`member | activity | company`; API v2 says `contact | organization | activity`.
We store v2's words and translate, so each surface answers in its own
vocabulary.

**Text is not stored.** `content` and `activityTitle` become a type, a length
and the URLs they mentioned; the words are discarded on the way in (ADR 0007).
The old `storeText` opt-in is retired (ADR 0038): a connection may still carry
it, and it changes nothing.

## What returns 501

Each answers `501 {reason: "not-implemented", message, docs}`, never a 404.

| Endpoint | Why |
|---|---|
| `POST /organizations` | OCMGR *derives* organisations — from non-enrichment corporate email domains and GitHub org memberships, with freemail excluded — rather than accepting them (`packages/engine/src/organisations.ts`). Both organization endpoints are keyed on a domain with no person attached, so there is no identity in the body to derive from and nothing to hang a `company` observation on. Writing the row anyway would make the aggregate half-derived and half-asserted, which is the worst of both: a rebuild would silently disagree with it. |
| `POST /source/{sourceId}/organization` | As above. |

`/api/v2` has its own list; see below.

## `/api/v2`

Common Room's **API v2** — the read surface their dashboards, exports and GTM
integrations use — is mounted at `/api/v2`, partially by design. The
specification's shapes are kept at `apps/api/test/fixtures/commonroom/api-v2.openapi.json`
and `apps/api/test/v2-contract.test.ts` validates our responses against it,
path by path, the same way the v1 suite does.

Every response is their envelope:

```json
{ "success": true, "data": [ … ], "meta": { "nextCursor": null, "recordCount": 12 } }
```

`limit` (1–1000; we serve at most 200 a page and give you a cursor),
`cursor`, `sort`, `direction` and `cols` all work as documented.
`recordCount` costs a count query, so it appears only when you ask for it with
`cols=recordCount`.

### What it serves

| Endpoint | From |
|---|---|
| `GET /api-token-status`, `GET /me` | Your key and workspace. `/me` describes the *key*, not a person: there is no user session behind an API token, so `loginEmail` is null and `role` is the widest scope the key holds. |
| `GET /contacts`, `GET /contacts/{id}` | Members. `cols` selects the columns; the default row is `id` and `name`. |
| `GET /activities`, `GET /activities/{id}` | Activity events, filterable by `contactId`, `startDate` and `endDate`. |
| `GET /activity-types` | Their documented ids plus every type your workspace has received. |
| `GET /activity-categories`, `GET /activity-sentiment` | `[]`. Both are label vocabularies their product derives by classifying activity; OCMGR classifies nothing and does not read the text (ADR 0007). An empty list is the true answer and keeps a client's filter rendering. |
| `GET /segments`, `GET /segments/{id}`, `POST /segments`, `PATCH /segments/{id}` | Segments: list, get, create, rename. |
| `GET /tags`, `GET /tags/{id}` | Tags. |
| `GET /custom-fields`, `GET /custom-fields/{id}` | Custom-field definitions. |
| `GET /providers` | Your connections. Their "signal source" is our connection: a place data comes from, with a kind and a name. |
| `POST /data-available` | `{success: true}` and nothing else. In their product it schedules an import; connections here poll on their own schedule and webhooks arrive when they arrive, so there is nothing to schedule. It exists so a post-upload hook keeps working. |

**Ids are `c_<uuid>`, not `c_<number>`.** Their documentation writes
`c_<number>`; their schema types every id as a string. Ours are uuids, so the
prefixed form carries one — and unlike `/community/v1`, where their ids really
are typed as integers and we have to fold, these round-trip: take an id out of
a list and read it straight back. Bare uuids are accepted on input too.

**`primaryEmail` requires write scope and a verified address.** Read-only
callers receive null, including on single-contact reads. Whole-address reads
use the coalesced `member.emails_revealed` audit. An email is
personal data and a pushed one is an unverified claim (ADR 0008), so by default
this column carries an address only when a source proved it. A workspace that
wants the claims as well opts in:

```sql
update workspace_settings set privacy = privacy || '{"v2UnverifiedEmails": true}';
```

There is no way to get an unverified address without asking for it, in either
sense of asking: the workspace opts in, *and* the request names the column.

**`content` on an activity is always `null`.** ADR 0007 again: the text was
discarded at ingest and there is nothing to return. The field is present rather
than absent so a client reading it gets the honest answer.

**`organizationId` filters contacts and activities by OCMGR's own organisations.** They are
derived rather than asserted — the `organisations` / `organisation_members`
pair, built from non-enrichment corporate email domains and GitHub org memberships — so the
contact must be a current member of the organisation and an activity must belong to such a member.
Memberships pending erasure are excluded. Two ways of naming
one are accepted, with or without the `o_` prefix: the organisation's uuid, and
the stable key `GET /v1/organisations` prints (`domain:acme.io`,
`github:acme`). Both are what the native surface hands out, so a client pasting
either gets the same page. The key and retained UUID of a live alias both select
the canonical organisation. Removing the alias restores their original scope.

An `organizationId` that matches nothing is **an empty page, not a 404**: their
own specification documents 200, 400, 403 and 429 for `GET /activities` and no
404 at all (`org_not_found` belongs to `GET /organizations/{id}`, which answers
501 here), and a 404 in the middle of a paging loop would stop a client that an
empty page lets finish. Listing the organisations themselves is still
`GET /v1/organisations` or `list_organisations`; `GET /organizations` stays on
the 501 list below.

`GET /contacts` and `GET /activities` return `501` for a requested
`lightFilter` group. Malformed JSON or a missing root `and`/`or` group with
nonempty clauses returns `400`. Use the supported query parameters, including
`segmentId` for a saved contact filter.

Contact custom fields carry JSON numbers and booleans in their declared types.
Dates are UTC timestamps, with a date-only value at midnight. Enum values use
the string type. Legacy text that cannot be represented in its declared wire
type, including a number that would lose precision, is returned as a string
with its original value. Cleared values are omitted.

**The optional columns cost what they say and nothing more.** `cols` decides
what is computed, not only what is rendered: a page of contacts that did not
ask for `activityCount7d` and friends does not read the activity table at all,
and a page that did gets one grouped pass over it for that page's people. The
exception is `sort=activity_count_*` or `sort=latest_activity`, where the
ordering needs the number before the page exists; that joins the same
aggregate. `entityCount` on `GET /segments` and `GET /segments/{id}` is the
**materialised** membership — `memberCount` as ADR 0025 records it, one query
for the whole page — rather than each saved filter re-evaluated. Both addresses
read the same table, so the count on a list and the count on the segment itself
cannot differ; it stays behind `cols` because it is still a read per page.

**`entityCount` leaves your own staff out; `GET /contacts?segmentId=` does
not.** The count is the community count every headline in OCMGR gives —
people with a verified email on one of `team_domains`, or the reserved `team`
tag, are not counted (ADR 0036). The contact listing is every person in the
segment, staff included, because it is Common Room's listing and theirs has no
notion of "your own team" to leave out. So a segment with a colleague in it
reports an `entityCount` one lower than the number of contacts its listing
pages through. To page through the set the count describes, read
`GET /v1/members?segment=…&team=false` instead.

**`sort` accepts more than we can order by.** `id`, `name`, `latest_activity`
and the seven `activity_count_*` windows are real. A lead-score or custom-field
sort falls back to `id` rather than 400ing, because sort order is a preference
and failing the request over one would be worse than answering it.

### What returns 501

Each answers `501 {success: false, reason: "not-implemented", message, docs}`,
never a 404. Unlike the v1 list, **these are permanent, with one exception**.
They are not features we have not got to; they are a different product — bought
data, a CRM object model, classifications of text this product does not keep.
The exception is `/organizations`, which is a gap and is marked as one.

| Endpoint | Why |
|---|---|
| `GET /lead-scores`, `GET /lead-scores/{id}` | Lead scoring is an enrichment product. OCMGR scores identity matches — whether two accounts are one person — not buying intent. |
| `GET /prospector-contacts`, `GET /prospector-companies` | Prospecting sells you people who are *not* in your community. This is a graph of the ones who are. |
| `GET /website-visits` | De-anonymised web traffic is bought from a data vendor. |
| `GET /job-openings`, `GET /news-items`, `GET /industries`, `GET /tech-stack-products` | Firmographic and technographic feeds, bought rather than observed. |
| `GET /job-titles` | A normalised title taxonomy. We keep the title the source gave, unnormalised, because normalising it loses the thing a person actually wrote. |
| `GET /locations`, `GET /locations/{id}` | A gazetteer. We keep city and country as the source wrote them and decline to guess the rest — a wrong split is a wrong blocking key. |
| `GET /topics`, `GET /topics/{id}` | Topics come from classifying message text, which is not stored (ADR 0007). |
| `GET /objects`, `GET /objects/{id}`, `POST /objects/{id}`, `GET /object-types` | Custom objects are a CRM modelling feature; OCMGR models people and their activity. |
| `GET /organizations`, `GET /organizations/{id}` | The only one on this list that is a gap rather than a position: OCMGR has organisations, derived rather than asserted, and no mapping from a Common Room organization id onto one. `GET /v1/organisations` and `list_organisations` answer the same question natively. |

`sparkSummary`, `recentSparkSummaries`, `leadScores`, `leadScoreKeyFactors`,
`recentWebPages`, `recentWebVisitsNumber`, `connectedCustomObjects`,
`jobHistory`, `phoneNumbers` and `activateMessage` are columns of the same
class: asking for them in `cols` is not an error, and they are simply absent
from the response.

## The trusted-connection policy

**This is the most important section on the page.**

The first push to a `destinationSourceId` creates a connection of kind
`generic`, named `commonroom-compat:<sourceId>`, with `trusted: false`.
Subsequent pushes use the compatibility connection's stored source ID. Other
connections in the workspace can share its display name and keep their own
provenance and trust settings.

Nothing in the API can turn `trusted` on. It is a person editing a connection,
which is the point: the flag decides whether a caller's assertion is treated as
proof, so a leaked push token must not be able to set it.

While it is untrusted, an `email` in a pushed body is recorded as an
**unverified** observation. Under ADR 0008 that means it can never merge two
people on its own — only an exact match to a *verified*, non-role address links
automatically; everything else goes to the review queue. A push that says two
accounts share an address gets you two contacts and a review item, not one
silently merged contact.

That is deliberate, and it is most of the reason to migrate. "Contacts merged
because of dumb data uploads" is the loudest complaint about the incumbent, and
a compatibility layer that accepted assertions as proof would reproduce it on
day one.

Turn it on only when the pushing system genuinely verifies addresses — your own
product backend, where the email is a login somebody confirmed. Then `email`
fragments are written `verified: true` and can link deterministically:

```sh
ocmgr connection list --json     # find commonroom-compat:<sourceId>
# set config.trusted = true on that connection
```

The same connection may carry `storeText`, the retired ADR 0007 opt-in; since
ADR 0038 it changes nothing, and message words are never stored.

Social handles (`linkedin`, `github`, `twitter`, `discord`) are recorded as
`xref` — a cross-reference the pushing system claims — never as proof. They are
canonicalised (`@ada`, `ada` and `https://twitter.com/ada` all become
`twitter:ada`), and the lookup side uses the same function, so `GET /members?twitter=…`
finds what `POST …/user` wrote however either was written.

## Where pushed data goes

| Their field | Becomes |
|---|---|
| `fullName`, or `firstName`+`lastName` | `name` observation |
| `username` | `handle` |
| `email` | `email`, `verified` = the connection's `trusted` |
| `linkedin`, `github`, `twitter`, `discord` | `xref` (`linkedin:in/x`, `github:x`, `twitter:x`, `discord:x#1234`) |
| `externalProfiles[].url` | `url` |
| `avatarUrl`, `bio` | `avatar_url`, `bio` |
| `companyName`, `titleAtCompany` | `company`, `title` |
| `city`, `country` | `location_city`, `location_country` |
| `companyDomain`, `roleAtCompany`, `region`, `rawLocation` | custom fields, `providedBy: commonroom-compat` |
| `tags` | member tags; read back as `member_tags` |
| `customFields[{id, value}]` | custom fields keyed by the id you sent; read back as `custom_fields` |
| `activityType` | the activity's type, through the registry |
| `timestamp`, `url` | `occurred_at`, `ref` |
| `parentActivity`, `subSource` | activity payload metadata |
| `content`, `activityTitle` | type, length and referenced URLs (as `contentMetadata` and `activityTitle`); never the text |

Older activity rows may keep that metadata under `payload.content`; new rows
use `payload.contentMetadata`. Both shapes contain metadata, never message
text. Historical rows are not rewritten for this key rename.

Tags, segment membership and custom-field values are **member-level**, not
per-account: a later merge unions them onto the survivor, and a split leaves
them where they were and records what the new member did not inherit. They are
deliberately not observations, so a shared tag can never pull two accounts
together — see ADR 0023. The `pushed_attributes` holding table this layer used
before them was drained into these tables and dropped (migrations 0016/0017).

The four fields with no observation field of their own — `companyDomain`,
`roleAtCompany`, `region`, `rawLocation` — become custom fields marked
`providedBy: commonroom-compat`. That is the first time they are actually
visible to whoever pushed them: the holding table was only ever read back for
tags and custom fields.

`rawLocation` is deliberately not parsed. "Seattle, WA" and "Hong Kong" need a
gazetteer to split correctly, and a wrong split is a wrong blocking key.

## Erasure

`DELETE /community/v1/user/{email}` runs `redact_member()` — OCMGR's only
destructive path (ADR 0016) — on every member carrying that address. It needs an
`admin` key, not a `write` key: every other route here is something an
integration does a thousand times a day, and a leaked push token should not be
able to erase a community.

It nulls observation values, the golden record and activity payloads, removes
the member's tags, segment memberships and custom-field values, and drops the
blocking keys derived from them. It keeps the member,
its identities, every link with its evidence and actor, the audit trail, and the
fact that each activity happened — its type, time and deep link. So "was that
merge correct?" and "who decided it?" still have answers, and "what did they
say?" and "who were they?" do not.

Two differences from theirs: it happens immediately rather than being queued for
up to 15 days, and it is final. A trigger refuses to write a value back over a
redacted observation, and the member is a permanent tombstone (ADR 0016's
2026-09-25 amendment, corrected 2026-09-26): a later push of a user or an
activity naming the same external id on the same compatibility connection
answers `409` with the member and the erasure time in `message` — and, since
Common Room's `reason` has no value for it, a `details: {erasedMemberId,
erasedAt}` beside it that a client can branch on instead of the sentence — and
writes only one payload-free `member.write_refused` audit row after rolling back
the refused write. It records actor, surface, route template, member id, erasure
time and refusal reason, and is visible through the existing Audit surfaces.
Within that connection a returning person needs a new source `id`. Another
generic push connection has an independent namespace, even for the same `id`.
The registry's read-only `idScope` declares the general rule: `global` shares
one tombstone across every connection of the same id namespace in the
workspace (GitHub, both Slack connectors and `piece:reddit` included);
`instance` uses `(connection_id, external_id)` (generic, CSV, Common Room and
every other piece included).
An independent identity starts a new member and can match live members; erased
members remain excluded.

The response says what it erased:

```json
{ "status": "success",
  "members": [{ "member_id": "…", "observations": 12, "activities": 3,
                "tags": 2, "segments": 1, "custom_fields": 3, "audit_id": "…" }] }
```

## Limits

Nothing here is a limit Common Room documents; they are all bounds on what one
request may cost, and a migrating integration will not notice any of them. They
are written down because a limit somebody discovers in production is worse than
a limit they read about.

| Limit | Value | Over it |
|---|---|---|
| Request body | 1 MiB | `413`, in each surface's error shape |
| Any string field in a pushed body | 8,192 characters | Truncated, and the push succeeds |
| `tags` per pushed user or activity | 200 | `400` |
| `customFields` per pushed user | 200 | `400` |
| `externalProfiles` per pushed user | 100 | `400` |
| Contacts per `POST /community/v1/segments/{id}` | 500 | `400`; send them in batches |
| Auto-created push connections per workspace | 200 | `400`; reuse a source id, or create the connection with `ocmgr connection create` |
| `destinationSourceId` | 64 characters of `A-Za-z0-9 . : @ + _ -` | `400` |
| `/api/v2` page size | 200 (their maximum is 1,000) | Served as 200 rows and a cursor, not an error |
| `/api/v2` cursor depth | 1,000,000 records | `400`; narrow the query instead |

A string is truncated rather than refused because an overlong bio should land as
an overlong bio; an array is refused rather than trimmed because dropping the
tail silently would lose data the caller believes it sent.

## Rate limits

Per API key, with the documented headers (`X-RateLimit-Limit`,
`X-RateLimit-Remaining`, and on a 429, `X-RateLimit-Reset` and `Retry-After`).
`Retry-After` is delta-seconds — how long until *one* more request is allowed —
because that is what RFC 9110 permits and what a client that backs off reads.
A 429 on `/community/v1` renders their body:

```json
{ "reason": "rate-limited",
  "rateLimit": { "intervalLimit": 600, "intervalRemaining": 0,
                 "intervalResetSeconds": 60, "waitMs": 100 } }
```

`/api/v2` renders the same object. Elsewhere it is ours,
`{error: {code: "RATE_LIMITED", …}}`. The default is
600 requests a minute per key; `ocmgr serve --rate-limit --rate-interval`
changes it. The limiter is in-process, so on a multi-replica deployment the
effective ceiling is that many times higher until the shared-state version
lands.

## Errors

`/community/v1` renders failures in their shapes: `{reason, message, docs}`,
with `reason` one of `invalid-request-body`, `unauthorized`, `forbidden`,
`not-found`, `not-implemented` or `error`. `/api/v2` renders theirs:
`{success: false, error: {code, message}}` with `code` from their documented
list (`invalid_parameters`, `contact_not_found`, …), except a 501, which is
`{success: false, reason: "not-implemented", message, docs}` — "we will not
build this" is not one of the codes their schema enumerates, and a caller has to
be able to tell it from a bad request. Our native `/v1` renders the same
underlying failures as `{error: {code, message, hint}}` using the codes in
AGENTS.md. One classifier, three renderings — the surfaces cannot disagree about
what happened, only about how to say it.

## What the API does not cover

The API replays what a source can send *now*. Historical activity that Common
Room already holds comes from their export, through the `common-room-export`
catalogue mapping (`ocmgr connection create --kind csv --config
'{"path":"…","mapping":"common-room-export"}'`). Run the importer for the
history and point the pushes here for everything after.

One consequence for routing: a push here is a `push` run, which is history for
a rule filtered on `activity_tags` (CF-vexhbvrf, ADR 0037). These routes have
no way to say a push is live, so a reply pushed here into a conversation that
was tagged before it arrived is ingested, matched and counted, and not
announced by a tag-filtered rule. Every other rule is unaffected: the time
guards on `occurred_at` decide those, whatever the run kind. To have tag
routing treat a feed as live, push it to the native `POST
/v1/sources/{id}/push` with `live: true` instead.

## Webhooks out, in their format

The other direction, and the half a migration usually forgets: your webhook
*consumers*. A zap, a Lambda, a warehouse loader written against Common Room's
payloads cannot always be rewritten on your schedule, so OCMGR publishes a
`commonroom.*` topic family carrying their field names and `version` strings
verbatim — `commonroom.contact` (`202304`), `commonroom.organization`
(`202304`) and `commonroom.activity` (`202506`).

There is a fourth, `commonroom.contacts-matching`, and it is listed in the
catalogue and offered by the portal but **nothing emits it**: Common Room's is a
daily sweep per segment, which needs a scheduled job over every workspace, and
the renderer and its contract test are what exist so far. Do not build against
it yet; `docs/events.md` says the same thing at greater length.

Point an Outpost destination at your existing endpoint, subscribe it to the
three topics above rather than to the native `member.*` ones, and add the shared secret
your consumer checks as a static `x-commonroom-webhook-secret` header on the
destination. `docs/events.md` has the setup and the table of fields that never
appear — the enrichment class, and `content`, which is message text OCMGR
does not store (ADR 0007).

That table is the same product position as `/api/v2`'s 501 list, one layer out:
lead scores, prospector data, website visits, industries, technology stacks,
revenue bands and headcounts are absent from a payload for the same reason they
501 on a route. Their compatibility policy makes an absent field a consumer's to
tolerate, which is what makes the trade work.

## Inbound delivery history

User and activity pushes are recorded in the same 14-day inbound log as vendor
webhooks. Their existing synchronous response fields are preserved, with
`inbound_event_id` and `duplicate` added. Use `ocmgr inbound list --json`,
`inbound show <id> --json` and `inbound replay <id> --json` to diagnose and replay.
Replay uses the compatibility mapping and current trust setting, retaining the
original observation timestamp. Raw payload inspection requires the workspace's
`events_include_personal_data` opt-in; transport expiry never deletes observations.
