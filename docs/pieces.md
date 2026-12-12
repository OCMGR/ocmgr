# Reviewed Activepieces sources

The pieces host reads HubSpot contacts, Reddit subreddit posts/comments, PostHog
persons/events, and — since hand-off 28 — Zoom webinar registrants and
attendees, Calendly bookings, YouTube video comments and Typeform responses
([below](#hand-off-28-sources)). Every supported kind has a reviewed mapping, recorded samples,
an exact package version and an npm SHA-512 integrity pin. Installing an arbitrary
package does not add a connector. All piece identity fields are unverified and use
the existing generic provenance rank; they cannot claim a vendor-verified login.

**Five more kinds are write-only.** `piece:salesforce`, `piece:snowflake`,
`piece:postgres`, `piece:s3` and `piece:google-sheets` are named by a *sink* mapping
(`packages/connectors/catalogue/sinks/`) and by no ingest one, so a connection of
one of them exists to hold a credential and nothing else: it has no backfill
recipe and no trigger, `connection verify` says so, and `ocmgr ingest` refuses.
[Sinks](sinks.md) is their page. The gate is unchanged — a piece appears as a
kind only once a mapping in this repository names it — and it is now read across
both directories rather than one.

A reviewed release **may** carry runtime dependencies (ADR 0028's 2026-09-14
amendment). They are installed into the piece's own private prefix with
`--ignore-scripts`, every package in the tree passes the licence gate or is named
in the mapping's `licence_override.dependencies` with a reason, and the install
receipt's digest spans all of it.

## Setup

The Docker image already contains every pin, both directions. Inspect them first:

```sh
ocmgr pieces list --json
ocmgr doctor --json
ocmgr connection setup piece:posthog --json
ocmgr connection create --kind piece:posthog --config '{"projectId":"123","region":"us"}' --secret apiKey=<personal-api-key> --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --pages 1 --json
ocmgr connection show <connectionId> --json
```

PostHog Cloud supports two authentication paths. Keep the personal API key flow
above, or use OCMGR's OAuth client when `OCMGR_PUBLIC_URL` is HTTPS:

```sh
ocmgr connection create --kind piece:posthog --config '{"projectId":"123","region":"eu"}' --json
ocmgr connection connect <connectionId> --json
ocmgr connection verify <connectionId> --json
```

Open the returned link while signed in to OCMGR as a workspace owner. PostHog's
consent screen asks you to approve OCMGR's `person:read`, `query:read` and
`project:read` access and choose one project. Choose the configured project;
a different project is refused before credentials are stored. If `projectId`
is omitted and PostHog returns exactly one granted project, OCMGR pins it;
otherwise set `projectId` and reconnect. When PostHog omits the granted-project
list, OCMGR checks access through that project's API before saving the grant.

No app registration or client secret is needed. PostHog fetches
`GET /oauth/clients/posthog.json` anonymously as its Client ID Metadata Document
(CIMD); the client ID is that route's absolute HTTPS URL. The route returns
404 and OAuth is unavailable without an HTTPS public URL. To check the document:

```sh
curl -fsS "$OCMGR_PUBLIC_URL/oauth/clients/posthog.json"
```

Tokens are stored in the workspace vault and refreshed before use. A revoked
grant marks the connection `needs_reauth`; run `connection connect` again.
Pasting `apiKey` selects the personal-key path, including when an older OAuth
grant is still stored. Remove the key before switching back to OAuth. The CLI's
`connection connect`, REST `POST /v1/connections/{id}/connect`, and MCP
`connect_connection` all return the same owner-browser handoff; finish with
`connection verify` or `verify_connection`.

Use region `eu` for PostHog EU Cloud. Self-hosted PostHog origins need a reviewed
mapping change; an arbitrary credential destination is not accepted as config.
PostHog person identity uses the first distinct ID. Events with another alias
remain separate until evidence or a human links them; the host does not guess.

For HubSpot and Reddit, create your own OAuth app. The shared connect flow stores
the returned tokens in the vault and refreshes them before use:

```sh
ocmgr connection setup piece:hubspot --json
ocmgr connection create --kind piece:hubspot --config '{}' --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:hubspot --json
ocmgr connection verify <connectionId> --json

ocmgr connection setup piece:reddit --json
ocmgr connection create --kind piece:reddit --config '{"subreddit":"mycommunity"}' --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:reddit --json
```

Register the callback printed by setup: `/connect/{piece}/callback`, with the
piece kind URL-encoded. OAuth needs a workspace owner to complete the browser
step. Reddit requests only identity/read scopes and a refreshable grant; HubSpot
requests contact and company read access; existing installations must reconnect for the added scope. [HubSpot enrichment readback](hubspot.md) covers property mapping, company facts and synchronization. No CRM write actions are exposed.

## Reddit reply coverage

Initial imports walk the submissions returned by `/r/{subreddit}/new`, flatten
nested comments and expand `morechildren` in batches of 100. Deleted authors do
not become identities, but their surviving children are still read. Source
`parent_id` values establish reply targets; text and mentions never do.
A separate `/r/{subreddit}/comments` poll runs every fifteen minutes and pages
new comments regardless of submission age. Missing parent activity stays
unresolved rather than attributing a reply to another participant.

Reddit API access and listing retention bound both walks: this is not a promise
of the subreddit's lifetime archive. Rate limits fail/defer with the checkpoint
intact; unavailable children are counted. A thread exceeding the 100,000-ID
checkpoint bound fails explicitly. All requests use the existing read scope.
[Reddit's API contract](https://www.reddit.com/dev/api/#GET_api_morechildren)
describes the tree expansion endpoint and its serial request requirement.

## Hand-off 28 sources

Each of these was written against the published tarball of its pinned package
(read with `npm pack`, never installed or run outside the host), and each reads
through the piece's own `custom_api_call` or its own trigger with the piece's
own auth. Every address is unverified. A `{prop}` a recipe puts into a URL path
is pattern-checked config or a vendor id matched against an anchored pattern,
and is URL-encoded; every recipe URL is relative to the piece's base, so no
value can point a call at another host. Bluesky is **not** shipped:
`@activepieces/piece-bluesky@0.1.8` has no notifications read (replies,
mentions and quotes of your account) and no `custom_api_call`; its only
community-shaped read is a keyword search, and its follower trigger is a
follower list, which is not community activity.

Two capabilities the mapping schema gained for these are worth knowing when
reading one. A **fan-out** recipe (`each`) walks a parent list — webinars,
scheduled events, a channel's uploads, the form — and reads one child page per
parent; a child record sees the parent only as `/ocmgr_parent/<carried value>`,
and a refusal listed in `skip` (a report for a webinar not held yet, a video
with comments off) is an empty page rather than a failed walk. A mapping's
**`events`** block turns a stream's records into hand-off 25's
`community_events` rows, and the activities carry the same
`payload.thread_ref`, so `analytics.events` and the event-scorecard recipe
count Zoom and Calendly beside Luma (the `source` column there is a piece
connection's kind, `generic`).

### Zoom (`piece:zoom`)

- **Reads** the connected user's webinars (`/users/me/webinars`), each one's
  approved registrants and its participant report. One `community_events` row
  per webinar (`venue: online`, `platform: zoom`, thread `zoom:event:<id>`, no
  join link); `event_registered` at the registration time and one
  `event_attended` per person per webinar at their first join, with
  `attendance_basis: joined`. Identity is the registrant id (a registrant list
  carries no Zoom user id), and an attendance prefers the registrant id so it
  lands on the registration's identity; a signed-in attendee who never
  registered is keyed on their Zoom user id. A registrant id belongs to one
  registration for one webinar, so **a regular attendee is one identity per
  webinar**, and the matcher joins them: the mapping declares its ids
  per registration, and two registrations on the same connection with the same
  address and names that agree (or no name on one side) are linked by the
  `registration_email` rule — see [Per-registration ids](#per-registration-ids).
- **Never reads** registration and custom questions, addresses, phone numbers,
  join URLs, durations or devices. A duration is never a score.
- **Scopes**: `webinar:read:list_webinars`, `webinar:read:list_registrants`,
  `webinar:read:list_past_participants` — the piece's own setup asks for five
  meeting *write* scopes, none of which is requested.
- **OAuth** uses a confidential General App with PKCE. Zoom's
  [confidential PKCE contract](https://developers.zoom.us/blog/public-pkce/)
  requires the client ID and secret in the code-exchange form as well as
  Basic authorization. The explicit `basic-pkce-body` mode implements that
  exception; refresh sends credentials only in the Basic header. Public-client
  OAuth is not required, and credentials stay in the server vault.
- **Live and history**: the piece has no trigger, so both walks are recipe-polls
  every 60 minutes and a backfill is the same walk. Each poll re-reads every
  listed webinar's registrants and report, so its request count grows with the
  number of unexpired webinars (Zoom rates the past-participant API "Medium"); the rows are
  idempotent, and a since-window is not built yet (CF-zmhiadsh). Zoom lists previous
  webinars only while they are unexpired; older history is not read. The
  past-participant list needs a Pro or higher plan with a webinar licence. A `404` for a
  webinar's report is read as no attendees, because that is Zoom's answer for a
  webinar not yet held; it is not yet narrowed to Zoom's error code, so a 404
  for any other reason reads the same way (CF-uvvzgvma). If a webinar that was
  held shows no attendance, compare it with its report in Zoom.
- **Recurring webinars** remain one series event. By default, the
  listing gives a recurring webinar's numeric id once, and Zoom answers
  `/past_webinars/{id}/participants` by numeric id for the **latest
  occurrence only**. So a weekly series is one `community_events` row, and
  attendance at earlier occurrences is not read. Opt into
  `webinar_attendance: all-occurrences` and reconnect with the additional
  `webinar:read:list_past_instances` scope to read retained instances and a report
  per UUID. UUIDs starting with `/` or containing `//` are double-encoded.
  Each instance adds `session_attended`, keyed by series, UUID and the existing
  registration/Zoom-user identity; rejoining and repeat imports do not add another
  session attendance. The first valid join encountered in a report is retained.
  These rows carry `session_id`, optional `occurrence_id`, `session_starts_at`
  and the existing series thread. They do not create occurrence calendar events,
  allocate registrations across occurrences, or duplicate `event_attended`.
  Historical participants use the same legacy attendance key, filling series
  participation for people seen only in an older instance while preserving
  already-imported rows and times. That row represents series participation, not an occurrence count;
  count `session_attended` separately for occurrences. Opting out stops new
  session collection and preserves imported history. Only recurring series
  still returned by the scheduled-webinar listing are discovered; expired
  series are not recovered. One bounded request is checkpointed at a time;
  checkpoints retain metadata and deduplication IDs, never participant profiles.
  This walk is optional: if it fails, registrants and latest attendance still
  commit, the walk keeps its place, and the failure is listed in the connection's
  `warnings` in setup status and on the source page, apart from its last verify
  result. A token without the added scope skips it, with no request to Zoom, until
  you reconnect. A series or occurrence Zoom answers `404` or `410` for is skipped
  with the same warning, and a later walk reads it if it reappears. So is one Zoom
  answers `403` for, because a `403` can be about one series or about the whole
  grant, and only the rest of the walk can tell: later series are still read, and
  each walk asks again. If a kind of read (instance lists, or participant reports)
  is refused and never answers in a whole walk, the warning says the connection
  may have lost access and stays until a later walk reads something; a backfill
  fails instead, and resumes after a reconnect. Any other failure retries hourly at
  the same position, so later series wait behind it. A report too large to remember
  in the checkpoint is still walked, and repeats keep their first recorded activity.
  What Zoom actually answers for each case has not been observed live: this reads
  the status code, and a refusal in a different shape stays a held failure.
- **Zoom Events**: select `product: events` when creating the connection (REST,
  CLI and MCP accept the same config). Keep standalone webinars in a separate
  connection. Events mode requests only `zoom_events:read:list_events`,
  `zoom_events:read:event_registration` and `zoom_events:read:event_attendance`.
  It needs a Zoom Events or Webinars Plus licence and reads the connected
  host's upcoming, past and cancelled events through the distinct
  `/zoom_events` API. Cancelled events update the event status without reading
  tickets or attendance. Each response page has its own resumable checkpoint. Event lists are
  enumerated before child reports so their 15-minute pagination tokens are
  consumed promptly. The checkpoint holds at most 10,000 events per status and 512 KiB of UTF-8 JSON;
  larger imports fail explicitly rather than silently omitting history. If a
  long worker outage expires a pagination token, the walk clears it and restarts
  that listing or report on its own; already ingested rows remain idempotent. A
  token refused within its 15 minutes is reported as a failure and retried. A
  report Zoom answers `403`, `404` or `410` for is skipped and counted in the
  connection's `warnings`, so that it cannot hold up the events behind it, and each
  walk asks again. If registration or attendance reports are all refused in a whole
  walk, the warning says the connection may have lost access; a refused event
  listing still fails the poll. Zoom's refusals have not been observed live.
- **Events tickets and attendance**: registration reports create identities keyed
  by event and ticket ID and `event_registered` activity at the reported
  registration date. Missing registration dates do not produce activity.
  Attendance reports create one `event_attended` and one `session_attended`
  per joined session, using actual session join times. Recording views, absent
  tickets and lobby-only presence do not count as session attendance. Reports
  without exactly one ticket ID or a join time are counted in ingestion
  statistics and skipped: choosing among multiple tickets could change the
  identity between registration and attendance reports.
  Event and session activities share the event's `zoom-events:event:<id>`
  thread. Neither private join links nor registration questions are retained.
  Hourly polling and backfill use the same bounded, idempotent walk.
- **Not read**: meetings. Zoom's meeting list does not say which meetings have
  registration on, and an event per listed meeting would put every internal
  call into the scorecard.
- **Egress**: `zoom.us` (OAuth) and `api.zoom.us`.

### Calendly (`piece:calendly`)

When the instance offers its Calendly app, create a connection without a personal
access token, press Connect and approve OCMGR in Calendly. The consent screen
requests `users:read scheduled_events:read webhooks:read webhooks:write organizations:read`:
your account, scheduled events and webhook subscriptions. OCMGR fills your user
and organization from the grant, then verify the connection. A pinned user or
organization must match the grant. Organization subscriptions require an admin
or owner. Once set, the organization stays with this connection. To switch
organizations, disable the old subscription while its credentials still work
and create a separate connection with the new account. You can change between
user and organization subscription scope on the same connection. Webhooks are
available on all plans.

```sh
ocmgr connection create --kind piece:calendly --config '{}' --json
ocmgr connection connect <connection-id> --json
```

Open the returned consent link while signed in as an OCMGR workspace owner.
Neither `user` nor `organization` is needed at creation: consent fills them in.
After approving, run `ocmgr connection verify <connection-id> --json`.
Until consent completes, verification, imports and webhook delivery report
that authorization is required.

Without the instance app, use the personal token instructions below. A stored
`apiKey` always takes precedence, including on a connection previously authorized
with OAuth; remove it before connecting through OAuth. There is no customer-app
OAuth setup for Calendly.

**Instance operator setup:** create a Production OAuth app at
<https://developer.calendly.com>. Register its single HTTPS redirect URI as
`${OCMGR_PUBLIC_URL}/connect/piece%3Acalendly/callback`. Request the five scopes
above; a new app has no access until scopes are requested. Copy the client ID,
client secret and webhook signing key when shown (once) into
`OCMGR_CALENDLY_APP_CLIENT_ID`, `OCMGR_CALENDLY_APP_CLIENT_SECRET` and
`OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY`. Set all three, alongside an
`OCMGR_AUTH_SECRET` of at least 32 characters. Restart OCMGR and check
`ocmgr doctor --json` and `ocmgr connection setup piece:calendly --json`.
Authorization uses S256 PKCE and Basic token authentication. Access tokens last
two hours; single-use refresh tokens rotate and are saved together with the new
access token. Concurrent refreshes of one connection share the result. Revoked
grants become `needs_reauth` on refresh. Calendly limits token issuance to eight
per user per minute.

The gateway requires the per-connection secret URL. For app-signed deliveries
it checks the webhook creator against the user who authorized the connection.
A user-scoped invitee event must also name that user in its event memberships.
The grant binds the authorized user and organization to the connection.
An older grant upgrades when a successful refresh confirms the same account,
or when the owner reconnects. Personal-token connections use their own signing
key. The app key stays in the environment.


- **Reads** `invitee.created` and `invitee.canceled` deliveries through one
  **signed** webhook subscription the host makes itself (see
  [Signed webhooks](#signed-webhooks-typeform-and-calendly)): `POST
  /webhook_subscriptions` through the piece's `custom_api_call`, scope `user`
  or `organization` from config, with the connection's `webhookSigningKey` as
  Calendly's `signing_key`. `event_registered` and
  `event_registration_cancelled` on the invitee's uuid (`invitee:<uuid>`; an
  address is not an id). Calendly makes a new invitee per booking, so a repeat
  booker is one identity per booking, joined by the `registration_email` rule
  as for Zoom above ([Per-registration ids](#per-registration-ids)). One `community_events` row per scheduled event:
  thread `calendly:event:<uuid>`, venue from the location type (physical →
  in person; Zoom, Meet, Teams, Webex, GoToMeeting → online; otherwise
  unknown), and Calendly's own status, so a cancelled event is cancelled.
  Each accepted invitee delivery reads the current `GET /scheduled_events/{uuid}`
  metadata through the existing token. Replay retains the original activity and
  timestamp without restoring an old title, schedule or cancellation status.
  A user-scoped connection refreshes metadata only when its selected user is
  still an event host. After an organization subscription is narrowed to one user,
  receipt inspection, queued processing and replay also require that user in the
  original booking's host memberships. Already imported activities retain their history.
  A missing event (404/410) imports the historical activity without changing event
  metadata; other lookup failures leave the delivery retryable.
- **Attribution** (ADR 0046): the invitee's `tracking.utm_source`,
  `utm_medium`, `utm_campaign`, `utm_content` and `utm_term`, which Calendly
  fills from the booking page's URL, become the activity's source-reported
  attribution. Ingest stores them only while `OCMGR_LINKS=on`, read in the
  process that ingests, which on Fly is the pieces app; they tie a booking made
  through a tracked link to that link. A value that does not conform, an email
  address among them, is dropped without costing the booking.
- **Never reads** questions and answers, reminder numbers, the Salesforce id
  in `tracking`, payments, cancellation reasons, cancel and reschedule links,
  meeting notes or the location's address or join link.
- **Personal-token credential**: a personal access token (`--secret apiKey=…`); where Calendly
  asks for token scopes, `users:read`, `scheduled_events:read`,
  `webhooks:read`, `webhooks:write` (`organizations:read` for the organization
  scope). On creation, OCMGR looks up the `user` and `organization` URIs
  through `GET /users/me`. This works through REST, CLI and MCP as well as
  the setup screen. Supply both config values to skip lookup; the screen
  keeps these overrides under Advanced settings.
- **History**: a backfill walks your scheduled events newest first and their
  invitees, twice — once for every booking, once for cancellations at the
  cancellation's time.
- **Egress**: `api.calendly.com`.

### YouTube (`piece:youtube`)

- **Reads** comment threads and all accessible reply pages on every video in the channel's uploads playlist. One `comment`
  per top-level comment and per reply, by the commenter's channel id
  (`channel:<id>`, global); fragments name, channel URL and avatar; `ref` the
  video URL, `payload.title` the video title, the thread the video. YouTube
  exposes no email address.
- **Never stores** the comment's words (they travel only as the transient
  body), like counts, moderation status or the video description. The owner's
  own uploads are not activity.
- **Scope**: `youtube.force-ssl`. Google's [discovery document](https://www.googleapis.com/discovery/v1/apis/youtube/v3/rest)
  lists only this OAuth scope for `commentThreads.list` and `comments.list`.
  Google includes comment management in the permission; OCMGR uses GET requests only.
  Existing `youtube.readonly` grants must reconnect. Verification reads a video's
  comments when an upload is available; an empty channel reports that comment
  access remains untested.
- **Live and history**: hourly, the fifty newest uploads and each one's hundred
  newest threads, including every reply page within those threads. A new
  backfill pages every upload, thread and reply. Older uploads and threads are
  outside the live window. Every reply page (up to 100 replies) costs one
  additional quota unit; busy channels can exhaust the daily quota. A video
  with comments off is skipped; a deleted reply parent is counted as unavailable.
  Other refusals, quota included, fail and preserve the checkpoint for retry.
  Config `uploads_playlist` is the channel id with `UC` → `UU`.
- **Egress**: `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`.

### Typeform (`piece:typeform`)

When the instance offers its Typeform app, create a connection without client
credentials and approve OCMGR on Typeform's consent screen. It requests form
and response read access, permission to register webhooks, and offline access
for refresh (`forms:read responses:read webhooks:write offline`).

```sh
ocmgr connection create --kind piece:typeform --config '{}' --json
ocmgr connection connect <connection-id> --json
```

Open the returned consent link while signed in as an OCMGR workspace owner.
After choosing the form and its email question, run
`ocmgr connection verify <connection-id> --json`. The existing hidden-field
choice and per-connection webhook URL secret and signing key are unchanged.

For a customer-owned app, register one under Organization → Developer apps →
Register a new app in Typeform's admin. Supply its name, website and redirect
URI `<OCMGR_PUBLIC_URL>/connect/piece%3Atypeform/callback`, then store its
`clientId` and `clientSecret` in the connection before connecting. The secret
is shown once. This path remains available when the instance offers its app,
and is the existing self-host path when it does not.

**Instance operator setup:** register an app in the same Typeform admin menu
with the same redirect URI, then set `OCMGR_TYPEFORM_APP_CLIENT_ID` and
`OCMGR_TYPEFORM_APP_CLIENT_SECRET` in the protected process environment. Set
both or neither, with `OCMGR_AUTH_SECRET` at least 32 characters long, and run
`ocmgr doctor --json`. The app's client ID is its grant identifier; no numeric
app ID is required. Client credentials never enter a workspace vault or the
piece runtime. Access tokens last one week; each refresh saves the rotated
refresh token with the access token. Revocation is detected as `invalid_grant`
on refresh and marks the connection `needs_reauth`; reconnect through the
consent link. EU data-centre accounts remain unsupported by this pin.

Authorize the account first, then choose a form and its email question in the setup
page. Manual form URLs, question references and hidden member IDs remain in
advanced settings. Discovery reads form structure, not submissions. A connection
without a selected form can be authorized but cannot import or subscribe yet.

The same choices are available outside the browser:

```sh
ocmgr connection discover <connection-id> --page 1 --json
ocmgr connection discover <connection-id> --resource-id <form-id> --json
```

Read `details.forms` for form IDs and labels, then `details.form.emailQuestions`
for the chosen form's email references. REST accepts `page` and `resource_id` on
`GET /v1/connections/{id}/discover`; MCP accepts them on
`list_discovered_targets`. Single-form mode remains the default.

Opt into account-wide discovery at creation with `form_mode: "all"`. Omit
`form_id`, `email_field_ref` and `identity_field`; use `form_overrides` keyed by
form ID for explicit identity choices. For example:

```json
{"form_mode":"all","form_overrides":{"AbCd12":{"email_field_ref":"work_email"}}}
```

The mode is immutable. New all-form sources have separate history; disabling
an older overlapping source does not remove its rows or deduplicate a new import.
All-mode identities and activities include the form ID to prevent cross-form
response-token or hidden-ID collisions. Forms without overrides stay anonymous.
The bounded census covers at most 1,000 forms in five 200-row pages. A worker
tick advances one discovery/subscription request; another census starts fifteen
minutes after the previous reconciliation finishes. History is an explicit
backfill with resumable per-form response pages. Two completed omissions plus a
403/404 detail check stop processing a disappeared form; failed enumeration
never prunes known subscriptions. Lost provider access may prevent removing the
old provider webhook. Once a form is removed, its late deliveries leave ignored
receipts with the body discarded. A delivery for a newly discovered form can
wait for its subscription to finish.

- **Reads** one `form_submitted` per response to the configured `form_id`, by
  a **signed** webhook the host subscribes itself (`PUT
  /forms/<form_id>/webhooks/ocmgr-<connection id>` with the connection's
  `webhookSigningKey` as the webhook `secret`; see
  [Signed webhooks](#signed-webhooks-typeform-and-calendly)) and a backfill of
  completed responses paging backwards with `before=<last token>`.
  `payload.title` is the form's title. In single-form mode, intake and replay
  check the signed form ID against the current selection. A late delivery from
  the previous form leaves an ignored receipt with its body discarded. For
  accepted deliveries the transport log (ADR 0021) keeps the raw body,
  including every answer, for 30 days. Erasure clears the copies it can
  attribute to the person.
- **Never reads** any answer but one: the respondent is keyed on the hidden
  field named in `identity_field`, else the email answer whose ref is
  `email_field_ref`, else the response token. Every other answer, hidden field,
  calculated score and response metadata stays in the transport log. A test
  fails if any other value reaches a record.
- **Attribution** (ADR 0046): hidden fields named exactly `utm_source`,
  `utm_medium`, `utm_campaign`, `utm_content`, `utm_term` and `oc_click` (the
  click token a tracked link appends) become the submission's source-reported
  attribution, stored only while `OCMGR_LINKS=on`. Declare them as hidden
  fields on the form so Typeform keeps them from the form's URL. No other
  hidden field, landing URL or ad-click id is read, and a value that does not
  conform, an email address among them, is dropped without costing the response.
- **Scopes**: `forms:read`, `responses:read`, `webhooks:write`, `offline` (the
  piece asks for thirteen).
- **Limits**: the piece's base is `api.typeform.com`; EU data-centre accounts
  are not supported by this pin.
- **Egress**: `admin.typeform.com`, `api.typeform.com`.

### Per-registration ids

Zoom's registrant id, Calendly's invitee uuid and Typeform's response token (used
when neither `identity_field` nor `email_field_ref` is set) name one
registration, not one person. Their mappings say so
(`piece.per_registration_ids`), and the matcher then links two identities of
**one** such connection automatically (`deterministic:registration_email`, ADR
0008 amendment 2026-10-06) when they share a normalised address and their names
agree under the matcher's name comparison, or one of them gave no name.

- **Not linked**: a role address (`info@`, `support@`… from the role-addresses
  catalogue); an address given under more than two different names on the
  connection (the shared-mailbox cap, counted per registrant name); two
  registrations whose names disagree — an assistant booking three colleagues
  under one address is three review pairs for a person to decide, never a merge.
- **Reversible**: it is an ordinary link. `ocmgr members explain` and
  `explain_link` show it; `unmerge_link` undoes it and records the "not the
  same" that stops the next match remaking it.
- **Unverified everywhere else**: the address is still the form's word. A
  registration's link to a Slack, GitHub or Discourse account, or to a second
  Zoom connection, is gated exactly as before (review, ADR 0008).
- **Counts**: a member's registrations on one connection are one account for
  the matcher's cluster cap, so a regular of many webinars can still be linked
  automatically to their other accounts. Explicit merges have no cap.
- **Limit**: once an address is on more than ten identities it is no longer a
  blocking key, and further registrations reach the rule through the name keys.

Typeform keyed on a hidden member id (`identity_field`) or an email answer
(`email_field_ref`) is keyed on a person, and the rule does not apply to it;
with neither set, a response carries no address, so there is nothing for it to
link on. An all-form source with either set for any form in `form_overrides` is
the same: the rule does not apply anywhere on that connection.

### Signed webhooks (Typeform and Calendly)

The pinned Typeform and Calendly triggers subscribe without a signing secret,
so their vendors would sign nothing and a delivery would be authenticated by the
gateway's secret URL alone — a URL anyone who can read the form's or the
organization's webhook settings can copy, and a forged submission is a member
with an address of the forger's choosing. These two mappings therefore use a
`signed-webhook` trigger instead of the piece's own: the host makes the
subscription through the piece's `custom_api_call` and auth, with two
per-connection secrets. New connections generate independent random values
and store them in the vault automatically. Explicit values are preserved.
For an existing connection missing these secrets, or to rotate them, run:

```sh
ocmgr connection update <id> --secret secret=$(openssl rand -hex 32) \
  --secret webhookSigningKey=$(openssl rand -hex 32) --json
```

The gateway requires **both** before a delivery is stored: the `secret`
in the URL (`<public URL>/webhooks/piece/<id>/<secret>`, compared in constant
time and redacted from every log line), and the vendor's HMAC-SHA256 with the
`webhookSigningKey` (`Typeform-Signature: sha256=<base64>` over the body;
`Calendly-Webhook-Signature: t=…,v1=<hex>` over `<t>.<body>`, refused more than
three minutes from `t`). Calendly instance connections with valid grants also
accept the instance app's signing key, as described above. A missing or invalid
signature or URL secret is a `401`/`404` and no row.
The signing key travels only in the subscription's request body, never in a
URL, a query or a header, and must be at least 32 characters; without both
values the worker subscribes nothing and its error names the command above.
Rotating either is the same command: the next poll unsubscribes and subscribes
again with the new URL and key. A delivery the vendor was still retrying against
the old URL or key is refused and may not be sent again, so run
`ocmgr ingest <id>` after a rotation: the backfill reads the same records.
Calendly refuses a second subscription to the same URL with `409`. A worker
that crashed between Calendly creating the subscription and the poll recording
its id would otherwise leave every later enable refused; on that `409` the host
lists the organization's subscriptions (one page of 100), removes the one whose
`callback_url` is exactly this connection's URL, and subscribes again with the
current key. One not on that page is not found, and the `409` stands: delete it
in Calendly's webhook settings.

### Google Sheets (`piece:google-sheets`, sink-only)

A write-only kind: the member and organisation sinks in [Sinks](sinks.md#google-sheets).

## Triggers and recovery

A worker reconciles connection lifecycle intent within a minute. Native piece
triggers receive onEnable/onDisable and a per-connection store. Changing config
reconciles the previous trigger before enabling the new configuration.
`ocmgr connection update <id> --config '{"enabled":false}'` disables a source
without deleting its identity or activity history.

The published HubSpot piece's contact triggers are polling triggers. OCMGR's
HubSpot mapping instead receives contact notifications through the inbound
gateway and hydrates those IDs using the piece's read action. In your own HubSpot
developer app, subscribe to contact.creation, contact.propertyChange, contact.associationChange, company.creation and company.propertyChange and set
the target to `<PUBLIC_URL>/webhooks/piece/<connectionId>/<secret>`. Set that
random secret with `connection update <id> --secret secret=$(openssl rand -hex 32)`.
A piece connection's gateway secret must be at least 32 characters: a shorter
one is refused when it is stored, and one stored by an earlier release is
refused at the gateway like a wrong one. `setup status` lists it under
`warnings`, `connection verify` reports it, and the first refused delivery
marks the connection's last verify failed (see
[Before upgrading](hosting.md#before-upgrading-rotate-short-webhook-secrets)). Remote
app subscription setup is a human step; OCMGR does not claim to register it using
a contact-read OAuth token.

HubSpot also reconciles contacts and companies every 15 minutes through modified-record search, with a daily full pass to recover late indexing and association-only changes. Source updates produce no contribution activity or ordinary activity alerts.

Reddit's pinned package has no native trigger. Its mapping polls the new-posts
read action every 15 minutes, paging through Reddit's bounded listing. PostHog
polls event read pages every 15 minutes, carrying pagination and a completed-window
watermark. Historical people are an explicit backfill; event polling starts at
enable time. Source API retention/listing limits still apply.

Inbound deliveries are persisted before acknowledgement and use the same
30-day log as native and Common Room pushes:

```sh
ocmgr inbound list --connection <connectionId> --json
ocmgr inbound show <inboundId> --json
ocmgr inbound replay <inboundId> --json
ocmgr jobs ls --json
```

One backfill recipe invocation is one page. Its data, cursor and store checkpoint
commit together. Conflicting store revisions roll back; retries cannot overwrite
a newer poll. Zoom, YouTube, Calendly and Typeform return a workspace proof with
their positioned backfill cursors. Pass the complete returned cursor to resume
an earlier page, including a preview. A workspace without a vault key can resume
only its stored position. The stored position also resumes across
upgrades and workspace key rotations. For an older copy without a valid proof,
omit the cursor to resume the stored page or pass `--cursor null` to start over.
Replacing a source token or completing fresh consent restarts parent discovery.
Removing the last source token preserves the last committed position and
discards unfinished reads. All-form Typeform stops accepting notifications for
the old grant and keeps its subscription IDs for cleanup. With a new grant,
Typeform discovers forms before accepting their notifications again. An
automatic refresh of the existing grant keeps its position.
If you replaced the legacy `token` credential on an older installation,
authorize the source again to rebuild its parent list and subscriptions under
the current account. Older checkpoints did not record that replacement.
Polling effects remain durable until matching/routing jobs have
been dispatched. A committed successful poll updates the connection’s `lastSuccessAt`
even when it finds no new contributions. This is the run-success clock used by
source health; `lastEventAt` remains the newest activity’s original timestamp,
and presence coverage keeps its separate source clock. Failed or paused polls,
not-yet-due checks and re-dispatching already committed effects do not advance it.
HTTP 429 delays are respected. Failed webhooks remain inspectable
and can be replayed after correcting their credentials or mapping.

## Installation and boundaries

Self-host operators can install a newly reviewed pin into `$OCMGR_DATA_DIR/pieces`:

```sh
ocmgr pieces install --dry-run --json
ocmgr pieces install --json
ocmgr pieces list --json
```

Installs use npm with scripts disabled, exact versions and integrity verification.
Current launch packages are self-contained bundles; a package with runtime
dependencies needs a reviewed bundled release. Disallowed licences are refused;
every published bundle omits its licence field and carries an explicit reviewed MIT
override. Their upstream licence notice and bundled third-party notices ship
with the installation. Before loading, inspection checks identity, recorded pins
and installed bytes against an unsigned local tree-hash receipt. This detects
code changes when the receipt is unchanged; it does not authenticate code against
a writer who can also update `.ocmgr-piece.json`. Such a writer can pass inspection
without changing the catalogue or lockfile pin and need not control the CLI.
Keep writable pieces directories and their parents under trusted operator control;
do not share them with untrusted users or workloads. Inspection also does not
prevent a local writer changing files between check and load. These local-write
attackers are outside the v1 boundary, not blocked by the integrity check. Within
one process the byte digest is cached against a stat of the same tree — name,
size, mtime, inode and mode of every file — and recomputed whenever any of those
move, so an install, a poll and a webhook delivery do not each re-read a
multi-megabyte bundle.

A referenced pin cannot be removed; `ocmgr pieces remove <name> --json` removes
only unused packages from the data volume. Image pins remain read-only.

Hosted API and worker processes set `OCMGR_PIECES_IMAGE_ONLY=1`. They use only
immutable `/app/pieces`; on-demand installs are refused. Run
`ocmgr worker --queues pieces` separately from `ocmgr worker --queues core`.
Self-host defaults to `--queues all`, including the embedded worker.

Each invocation is a separate Node process with only PATH, a temporary HOME and
a heap setting. Only the selected access token/API key is injected; refresh grants
and client secrets stay in the host. The child can read its installed code and
runner dependencies, write its temporary directory, and access the network. It
cannot read the database environment, spawn children, use native addons or generate
code from strings. Its outcome travels on a dedicated file descriptor, so anything
the package prints to stdout or stderr is a log the host discards rather than a
corrupted result. The host limits invocation time and outcome size and suppresses
provider logs/errors. Node heap limits are not an OS limit on all native/buffer
memory; container memory limits remain necessary. A piece's `fetch` goes through
`@ocmgr/egress`: under `OCMGR_EGRESS_PRIVATE=deny` (the hosted default) private,
loopback and link-local destinations are refused, DNS answers are pinned for the
connection, and redirects are rejected. Raw sockets are not confined, so reviewed
packages remain trusted with the credentials supplied to them. See
ADR 0028.

`GET /v1/pieces` and MCP `list_pieces` expose the same pin inventory to admins.
Install/remove are terminal-only because they write the instance data volume.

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
