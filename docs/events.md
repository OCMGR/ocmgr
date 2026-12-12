# Event destinations

Send community events to a webhook, or poll the same log with your API key.
Open **Settings → Destinations → Add destination**, enter a webhook URL and
choose topics. Each topic has a description and a sample. The screen also shows
whether this workspace permits personal data in event bodies.

Only an owner or an `admin` credential can create, update, archive, enable,
disable, retry or rotate a destination. Reads require `read`. Destination
credentials go directly to the delivery service and are never stored by OCMGR.

Delivery may be unavailable under the operator’s network policy. Events remain
recorded and can be read through the API or CLI. Operators should follow the
[delivery egress policy](#delivery-egress-policy) before enabling delivery.

## Publication backlog

Settings → Destinations shows the workspace's publication backlog, refreshed every
30 seconds: **N waiting to send · oldest X ago**, failures still retrying, and
stopped publication needing recovery. This is acceptance by the delivery service;
individual destination attempts remain on each destination's detail page.
The age starts when OCMGR recorded the event, not when the source activity happened.
When delivery is off, the strip says so rather than promising that history will send.

The same read is available with `read` scope:

```sh
ocmgr events list --summary --limit 1 --json
```

REST: `GET /v1/events?summary=true&limit=1`. MCP: `list_events` with
`{"summary":true,"limit":1}`. The optional `summary` contains `configured`,
`pending`, `failedRetrying`, `stopped`, `unpublished`, and
`oldestPendingSeconds` (null with no pending events). It describes the whole
workspace regardless of list filters or pagination. Without `summary`, polling
keeps its existing minimal response and does not run the aggregates.

`pending` includes failed and stopped events still awaiting service acceptance.
`failedRetrying` counts failed attempts owned by an automatic job still within
its retry and heartbeat limits. `stopped` counts permanent refusals, exhausted
attempts, and attempted events without a live owner. It needs explicit recovery
with `POST /v1/events/publish` or `ocmgr events publish --json`.
`configured` reports configuration, not service health or worker liveness.
Published events are excluded; `unpublished` history is counted separately and
requires the [explicit since replay](#inspect-retry-and-rotate).

The pending aggregate uses `outbound_publications_pending_idx`; retained history uses
`outbound_publications_unpublished_idx`. Both are tenant-filtered partial-index reads,
with no payload projection or scan of the published log.

Publication state is authoritative in `outbound_publications`; `outbound_events`
retains the event body. An insert trigger initializes state. For one release,
legacy publishers' state updates are forwarded into the new table; current
publishers write only the new table. Legacy body-change triggers and columns stay
until the later contract release. Erasure and publishers retain body-before-state
locking. Release A’s paced background job copies historical markers in 1,000-row
transactions without overwriting rows initialized or changed by either generation.
A completeness check must pass before the four obsolete partial indexes are
dropped concurrently. See [the operator cutover notes](#publication-cutover).

The new table uses fillfactor 70 from its first insert. Normal claim, attempt and
completion updates change index keys or predicates and cannot be HOT. Reserved
page space may reduce new-page updates; error/body-marker-only updates can be HOT.
The narrow-table WAL benefit of fillfactor still needs the benchmark.

## Add a webhook

Create a private JSON file (permissions 0600) containing:

```json
{"type":"webhook","topics":["member.created","activity.created"],"config":{"url":"https://your-service.example/events"}}
```

```sh
ocmgr events destination create --file destination.json --json
ocmgr events destinations --json
ocmgr events destination show DESTINATION_ID --json
ocmgr events destination types --json
```

Creation returns `destination` and a **signingSecret shown once**. Copy it into
your receiver's secret store. Later reads never return it. Optional custom
headers use `config.custom_headers`, a JSON-encoded object of header names and
values; headers are write-only. Keep credentials out of command-line arguments.

`topics` is a non-empty catalogue list or the string `"*"`. Queue and stream
forms are generated from `destination types`: each config or credential field
has a label, type, required flag and sensitive flag. A RabbitMQ `server_url` is
`host:port` with no scheme — the delivery service adds `amqp://` and the
credentials itself, and a value with a scheme is refused at save. Self-host Settings offers
these under **Queues and streams**. The hosted launch UI offers webhooks;
REST, CLI and MCP support every advertised type.

## Verify a signature

Install `standardwebhooks` in your receiver. Verify the **raw request body**
before parsing JSON, with the destination's secret:

```ts
import { Webhook } from 'standardwebhooks';
const event = new Webhook(process.env.WEBHOOK_SECRET as string).verify(rawBody, {
  'webhook-id': req.headers['webhook-id'] as string,
  'webhook-timestamp': req.headers['webhook-timestamp'] as string,
  'webhook-signature': req.headers['webhook-signature'] as string,
});
```

Verification rejects invalid signatures and stale timestamps. Deliveries are
at least once and may arrive out of order. Deduplicate by `webhook-id`; native
payloads also carry `event_id`. Use `occurred_at` for the change's time, and read
the current member if events arrive out of order.

## Inspect, retry and rotate

A destination, event or delivery-attempt id the delivery service says it does
not have, in this workspace, is `NOT_FOUND` (exit 3, HTTP 404) on every surface:
list what exists and use an id from there. A 404 the service did not explain —
what a wrong path in the delivery service URL, or a proxy in front of it, looks
like — stays `CONNECTOR`, and its hint says to check that setting with `ocmgr
doctor` (CF-lhjoiorr).

Automatic publication starts when the first successful delivery-service probe is
registered in the database, by a sweep or explicit recovery. The instance timestamp
in `ops.events_delivery_state` is shared by concurrent callers. The immutable `workspace_settings.events_delivery_since`
timestamp is returned as `eventsDeliverySince` by `list_events`,
`ocmgr events list --json` and `GET /v1/events`. Configuration alone does not
start the clock: the service must answer successfully. Turning delivery off and
on again, or restarting, keeps that first timestamp.

The boundary is compared with when an event was **recorded**, not with its
`occurredAt`. An `activity.created` recorded today by a connection added today
carries the activity's own date, which may be years old; it is still news and is
delivered. Two cases start the boundary earlier than the probe:

- A workspace created after delivery was switched on starts at its own creation,
  so nothing it records before the next sweep is mistaken for history.
- A workspace that had already published events before this boundary existed (an
  install upgrading while it delivers) starts at its own creation too: what is
  pending there is its in-flight tail and its retries, and they continue.

Pending events recorded before the boundary are retained as **`unpublished`**,
with the reason `recorded before delivery was switched on`. They do not count as
stuck delivery and are never automatically sent, and `ocmgr events retry` refuses
them because the delivery service never had them. To intentionally send history,
use an admin credential (or the local operator CLI):

```sh
ocmgr events list --status unpublished --json
ocmgr events publish --since 2026-09-13T00:00:00Z --dry-run --json
ocmgr events publish --since 2026-09-13T00:00:00Z --json
```

`since` is inclusive and is compared with `occurredAt`, the date a person asks
about. Each call selects up to `--limit` events (default 100,
maximum 500); repeat until `matched` is zero. `matched` counts the selected batch,
`unpublished` counts its previously marked history, and `touched` counts events
whose publication was attempted. `matchedTotal` counts everything the same
`since` still reaches across every batch, so one dry run previews the whole
replay. A dry run reports counts, writes nothing and
contacts no delivery service. A replayed event that fails is left `failed`, is
not retried automatically, and is selected again by the same `since`; a batch of
events the service keeps refusing therefore keeps `matched` above zero, and
`errors` says why.
Explicit publication follows the same rules as automatic publication. On a
hosted workspace over its usage cap, only `member.redacted` is sent. The other
events count in `deferredByCap`, `capped` is true, and `hint` names the cap
setting; repeating the call sends nothing more until the cap is lifted. A batch
selects every pending `member.redacted` before any other event, so a backlog of
capped events in front of an erasure cannot keep it from being sent
(CF-vzviaofj). Billing
is off on a self-hosted install, so it reads no cap. An event that a live
automatic `events.publish` job still owns is left to that job and counted in
`ownedByJob`. The job's own retry would otherwise attempt it a second time.
Once that owner is stopped, out of attempts or silent for three hours, explicit
publication recovers the event.
Without `--since`, even `--id` cannot send marked history. REST
`POST /v1/events/publish` and MCP `publish_events` accept the same `since`,
`limit` and `dry_run` fields; publication requires admin scope.

The delivery service sends to the destinations that exist at delivery time. A destination
created later has no separate history boundary: an explicit history replay goes
to the destinations subscribed when it is delivered. The same cutoff and replay
rule covers the native topics and their `commonroom.*` counterparts.

Automatic publication to the delivery service makes at most nine attempts (the initial call
and eight retries). The first wait is 10–20 seconds and each later one doubles,
so jittered exponential backoff gives roughly 42–85 minutes of waits in total,
plus attempt time; the four-hour delay cap is not a four-hour recovery window. After retries are exhausted, publication
needs operator recovery. Once the delivery service is healthy, run:

```sh
ocmgr events publish --json
```

With no `--id` or `--since`, this selects a bounded batch of pending events at or
after the delivery boundary, including rows whose automatic publication stopped. Inspect `ocmgr events list --status
failed --json` as well. Retries from the delivery service to each destination
have a separate window from publication to the service.

```sh
ocmgr events attempts --destination DESTINATION_ID --status failed --json
ocmgr events attempt show ATTEMPT_ID --json
ocmgr events retry EVENT_ID --destination DESTINATION_ID --json
ocmgr events destination rotate-secret DESTINATION_ID --json
ocmgr events destination disable DESTINATION_ID --json
ocmgr events destination enable DESTINATION_ID --json
ocmgr events destination update DESTINATION_ID --file patch.json --json
ocmgr events destination delete DESTINATION_ID --json
```

`events retry` redelivers an event the delivery service has already accepted.
A pending or failed event it never accepted has no delivery to retry, so the
retry is refused and the hint names `ocmgr events publish --id EVENT_ID --json`
(REST `POST /v1/events/publish` with `event_id`, MCP `publish_events`); history
marked `unpublished` names the `--since` replay instead.

Attempts report the response code, time and outcome, with `nextCursor` for the
next page. Response bodies and headers are withheld: a receiver may echo
credentials or erased personal data. The destination list shows consecutive
failures among its twenty most recent attempts. A failed request to inspect
status is an error, never a healthy-looking empty history.

List delivery statistics use one tenant metrics query, rather than paging all
attempts for each destination. Counts use the rolling window; chart buckets
are UTC calendar days. The latest successful delivery is looked up separately
and concurrently for each destination. Both reads abort their HTTP request
after two seconds and share bounded 60-second process caches. If metrics are
unavailable or truncated, statistics are null; if only the latest-success
lookup is unavailable, its timestamp is null and counts remain available.
Destination mutations invalidate the tenant's cached statistics. The cheap
20-attempt health read and its existing error behaviour are unchanged.
See [delivery statistics](api.md#delivery-statistics-and-readiness).

Publication to the delivery service is limited to nine automatic attempts
(one initial call and eight retries), including attempts interrupted by a worker
restart. A permanent refusal stops automatic publication immediately.
`events.sweep` probes delivery availability, records each workspace's boundary,
and relabels pending events recorded before it in batches of 1,000 per workspace;
it visits only workspaces with no boundary yet or with such events, so a steady
state opens no tenant transaction. A full history batch schedules another sweep. The sweep queues only
unowned, never-attempted events at or after the boundary. `events.publish`
rechecks the cutoff before claiming an event and before spending an attempt,
so an old queued job cannot publish excluded history. A job claims its event
before checking the spending cap, so capped events cannot block other tenants
or later erasures. The owner retains control across cap deferrals and retry
backoff; cap waits do not spend publication attempts. `ocmgr jobs retry --queue
events.publish --json` preserves that owner when retrying a dead letter, including
one that failed before its first publication attempt. Every run of the owner
refreshes its claim. If an owner has never attempted its event and has not
claimed it for three hours, well beyond the retry window above, the sweep
treats the owner as dead-lettered, releases the event and publishes it again
without an operator. A claim is exclusive, so an owner that was only late
cannot publish the event a second time. If delivery is switched
off before any attempt, the event becomes sweepable again when delivery returns.
An event already attempted when delivery is switched off still needs explicit
publication to recover after its queued job completes without a delivery service;
that job lets go of the event as it completes, so explicit publication does not
count it in `ownedByJob`.
Inspect these failures with `ocmgr events list --status failed --json`; after fixing the
cause, explicitly recover an event with `ocmgr events publish --id EVENT_ID --json`.
Confirm its `status` is `published` with `ocmgr events list --status published --json`.

Rotation returns a new secret once. Delivery workers switch keys within one
minute; after that the old key no longer validates new deliveries. Coordinate the receiver change with rotation; retry deliveries
that failed during the change. Deleting **archives by disabling** the destination;
its ID and history remain and it can be enabled again.

All destination mutations, retry and the operator portal accept `--dry-run` at
the terminal. They print a redacted request and contact no delivery service.
Use a private JSON patch file for updates; omitted config fields are retained.

## Erasure and retention

The outbound ledger exposed by `list_events`, `ocmgr events list` and
`GET /v1/events` has a **90-day history window**. The hourly `events.retention`
job deletes older events only after publication is terminal and no pending MCP,
routine or segment-card delivery or unresolved destination hold needs them.
Every sink watermark must have passed the event, including disabled and archived
sinks. A watermark for cleanup topics alone does not release a disabled sink’s
subscribed backlog. Busy event or publication rows wait for a later sweep while
other eligible rows can expire. Ordinary events held by a lagging sink expire at 180 days; that sink needs
a backfill. `member.redacted` and `organisation.dissolved` wait for every sink
without a maximum age. Pending work and unresolved holds have no age override.
MCP replay cursors do not extend retention. Activity history and audit history
are unaffected.

Each run uses the restricted sweeper role for at most twenty transactions of
1,000 events, oldest first per workspace, with 30-second statement and two-second
lock timeouts. RESTRICTIVE database policies enforce the 90-day age boundary.
Dependent usage receipts, publication state and empty old commit rows are removed
in the same transaction. An event waits until its usage receipts are 90 days
old, which also covers the three-day usage rollup window; daily usage totals
keep their existing retention. No payload read or
application DELETE privilege is added. The job runs even without event delivery configured and
skips a run when archiver metadata reports a failure newer than its last success.
Logs named `events: ledger retention` give counts per table and `capped`; a
lagging sink is logged once per run as `events: ledger retention held by sink <id>`.
The bounded batches are the WAL limit when no archiver failure is reported.


An erasure tombstones the recorded member events in OCMGR and announces
`member.redacted`. Subscribers must erase their own copies, including copies
under merged member IDs. The delivery service's pinned API has no event-delete
or event-expire operation. OCMGR therefore exposes no retained event bodies or
attempt response bodies from that service. Retained delivery bodies expire
under an explicitly configured **14-day retention** policy, checked every
minute (plus the sweep duration while the retention process is healthy); immediate removal there
is not supported by that API. For the same reason `events retry` (MCP
`retry_event_delivery`) refuses an event an erasure has redacted with
`CONFLICT`: the service would redeliver the body it kept from before the
erasure. This also applies when erasure changes part of a published body, including a one-person organisation’s name or a shared thread reference on someone else’s activity. The native ID and its Common Room delivery ID share the retry decision. An event cleaned before its first publication attempt can still be published and retried with its cleaned body. If erasure changes it after the attempt is recorded, OCMGR conservatively refuses a later manual retry even when the final handoff used the cleaned body. Each dialect reads the current body after delivery-service setup, immediately before publishing. Agent event deliveries check subscription access at that point, including when replay needs a separate request to retry a retained pointer. A manual retry rechecks the local event after the delivery service confirms the destination and event, immediately before OCMGR sends the retry request. Archiving a destination preserves its history.

Publications first attempted before migration 0277 lack a record of subsequent body changes. In a workspace with an erasure, OCMGR refuses manual retries of those older organisation events whose identifying fields are absent and activity events whose references match the erasure writer’s surrogate or canonical URL formats. Some events originally had those forms. Read the local event log for the current snapshot and reconcile any earlier copy with the recipient.
See the operator section for the configured retention mechanism.

That refusal covers only the retries OCMGR itself sends. The delivery service
still holds the pre-erasure body for its retention window, and two paths reach
it without asking OCMGR: the service's **own retry schedule** for an attempt
that was still failing when the erasure happened, and, on a self-hosted
`events` profile, the **delivery service's own portal**
(`create_destinations_portal`), which talks to that service directly and can
redeliver any event it still lists. A
subscriber can therefore receive a member's old body after `member.redacted`;
it must apply the erasure it was sent to whatever arrives later, not only to
what it held at the time. Disable a destination (`ocmgr events destination
disable <id>`) to stop the service's own retries to it.

## Which write paths emit

All ordinary ingest routes converge on the same transactional recorder.
Re-reading an existing activity does not announce it again. No payload or
personal-data gate changes are part of destination management.

| Path | Event path | Silent cases |
|---|---|---|
| Ingest | `ingest.ts` &rarr; `recordEvents` &rarr; member, identity and activity created | Existing dedupe keys |
| Backfill and CSV | `backfill.ts` &rarr; `ingest` | Existing dedupe keys |
| Inbound and replay | `inbound.ts` &rarr; `ingest` | Duplicate or erased deliveries |
| Pieces poll | `piece-jobs.ts` &rarr; `ingest` | Existing dedupe keys |
| Profile recompute | `profiles.ts` &rarr; `recordMembersUpdated` | Unchanged attributes |
| Merge and split | `review-decide.ts` / `unmerge.ts` &rarr; member hooks | No-op link changes |
| Erasure | `redact.ts` &rarr; `recordMemberRedacted` | Already erased |
| Tags, explicit segments and custom fields | `labels.ts` / `segments.ts` &rarr; shared membership event helpers | An idempotent re-tag |
| Segment membership | `segment-membership.ts` &rarr; `recordEvents` | No membership transition |
| Organisations | `organisations.ts` &rarr; `recordOrganisationEvents` | Unchanged rebuilds; historical refreshes |
| Presence | `presence.ts` | Presence is not contribution activity (ADR 0030) |
| Historical migration | `migration/apply.ts` with `historical: true` | Historical import is silent (ADR 0029); native cutover resumes normal events |

### The modules that write the rows

The table above is how the paths read; the list below is what the code does,
and `test/event-write-paths.test.ts` checks it by **discovering** every module
that inserts a row this catalogue promises an event about — an activity, a
member, an identity, a tag, a segment membership, an organisation — rather than
by trusting a list somebody typed. A new module that writes one of those rows
and announces nothing fails that test until it either records the event or is
classified here with a reason.

| Module | Announces |
|---|---|
| `packages/engine/src/fragments.ts` | `identity.created` when a provenance carrier is created directly on an existing member; corrections do not create or merge people. |
| `packages/engine/src/manual-activity.ts` | `identity.created` once when a manual actor is created on the existing member. No phantom member or merge event; ingest announces `activity.created` (ADR 0037). |
| `packages/engine/src/ingest.ts` | `member.created`, `identity.created`, `activity.created` |
| `packages/engine/src/labels.ts` | `member.updated` |
| `packages/engine/src/segments.ts` | `segment.member_entered`, `segment.member_left`, `member.updated` through `segment-membership.ts`, for actual transitions only |
| `packages/engine/src/segment-membership.ts` | `segment.member_entered`, `segment.member_left`, `member.updated` |
| `packages/engine/src/organisations.ts` | `organisation.created`, `organisation.updated`, `organisation.dissolved`, for organisations a non-historical rebuild or refresh actually created, changed or dissolved; changed enrichment headcounts also emit `organisation.updated`. |
| `packages/db/src/cluster.ts` | Nothing. Below the events layer: the matcher and the review queue record the merge. |
| `packages/db/src/cluster-persist.ts` | Nothing. Below the events layer: the matcher and the review queue record the merge. |
| `packages/db/src/labels.ts` | Nothing. Below the events layer: a merge moves the loser's tags and segments to the survivor and returns the changes, which the merge path records. |

## The catalogue

Twenty-two native topics, versioned `v1`, plus the four `commonroom.*` ones
below. `ocmgr events topics --json`,
`GET /v1/events/topics` and the `list_event_topics` MCP tool all return the
same list with a **complete sample payload** for each — generated from the Zod
schemas the events are validated against, so a sample cannot drift from the
shape you will actually receive. Write your subscriber against those rather
than against this table.

| Topic | When |
|---|---|
| `member.created` | A person appeared in the community for the first time. |
| `member.merged` | Two members turned out to be one person. Old ids stay resolvable. |
| `member.split` | A merge was undone; accounts moved out into their own member. |
| `member.updated` | A tag, a segment, a custom field or a recomputed attribute changed. |
| `member.redacted` | An erasure request was carried out. Ids only — delete your copy. |
| `segment.member_entered` | Somebody entered a segment — the saved filter started matching, or a person added them. |
| `segment.member_left` | Somebody left a segment — the filter stopped matching, they were removed, or they were erased. |
| `identity.created` | A new source account was ingested and attached to a member. |
| `activity.created` | Somebody did something on a connected source. |
| `review.item_created` | The matcher could not decide a pair and opened a question. |
| `review.item_decided` | Somebody — a person or an agent — decided it. |
| `import.completed` | An ingest run against one connection finished, with counts. |
| `organisation.created` | An organisation appeared for the first time, derived from a domain or a GitHub org. Named only with personal data on when one person is in it. |
| `organisation.updated` | Something about a derived organisation changed, with the names of the fields that did. |
| `organisation.dissolved` | A derived organisation stopped being derived — the last member left, or a rebuild no longer produces it. |
| `connection.unhealthy` | A connection stopped working, with the vendor's own reason. |
| `routing.delivered` | A routing rule posted a card to Slack, or recorded why it could not. |

Every payload carries the same four envelope fields:

```json
{
  "specversion": "v1",
  "event_id": "018f0000-0000-7000-8000-0000000000ff",
  "workspace_id": "018f0000-0000-7000-8000-000000000001",
  "occurred_at": "2026-09-09T10:00:00.000Z"
}
```

`event_id` is also the id the event was published under, which is what makes
delivery idempotent end to end: delivery is at least once, so a subscriber that keys on it can be re-driven safely.

`occurred_at` is when the **change** happened, not when it was sent. A backlog
published after an outage arrives with the timestamps it always had.

### Common Room's format

Four more topics carry the *same events* in Common Room's published webhook
shape, so a consumer written against theirs keeps working after a migration —
the webhook half of what ADR 0022
did for the REST API.

| Topic | Rendered from | Their `version` |
|---|---|---|
| `commonroom.contact` | `member.created` | `202304` |
| `commonroom.organization` | `organisation.created` | `202304` |
| `commonroom.activity` | `activity.created` | `202506` |
| `commonroom.contacts-matching` | — (see below) | `202304` |

**Subscribe to one family or the other.** `commonroom.contact` and
`member.created` are the same event said twice; a destination subscribed to both
receives two deliveries per person.

They are **rendered, not recorded**: `outbound_events` holds one row per thing
that happened, in OCMGR's shape, and the Common Room payload is computed
from that row when it is published. So `GET /v1/events` shows one row, and the
personal-data gate is applied exactly once — where the row was written, which is
what makes it impossible for a renderer to add an address to an event recorded
without one.

The wrapper is theirs:

```json
{ "payload": { }, "id": "<our event_id>", "source": { "type": "workflow", "id": 0, "name": "New contact" } }
```

`source.id` is `0` unless a segment or rule played the part of a workflow, in
which case it is a stable 32-bit hash of that row's id — their field is numeric
and ours are uuids. **Match on `source.name`, not on `source.id`.**

The shared secret their consumers expect, `x-commonroom-webhook-secret`, is a
**static header on the destination**, set in the portal beside the URL
(Destination → Headers). It rides alongside the delivery service’s Standard Webhooks
signature rather than replacing it; verify whichever your consumer already
verifies.

#### What never appears

Their contact shape has forty-two fields and ours renders six to twelve of them.
That is a product position, not a backlog: everything below is enrichment
OCMGR does not collect and will not estimate. Their own compatibility
policy makes an absent field a consumer's to tolerate.

| Field | Why it is never there |
|---|---|
| `content` (activity) | ADR 0007: OCMGR does not store what people said, so no format of ours can carry it. Absent rather than `""` — a consumer skips an absent field and renders an empty one. |
| `industry`, `technologies`, `description`, `logoUrl`, `revenueRangeMin`, `revenueRangeMax` | Company enrichment. No provider is called; a guess in a field a consumer files as fact is worse than nothing. |
| `employeeCount` | We hold a count of *community members* at that organisation. Theirs is a headcount. The same number in the same field meaning two different things is the worst of the three options. |
| `firstSeenWebVisitDate`, `firstSeenWebVisitUrl`, `lastSeenWebVisit*` | There is no web tracker. `/api/v2`'s 501 list says the same thing. |
| `categories`, `sentiment`, `topics` | Classification of message text, which is not stored. |
| `phoneNumbers`, `professionalEmail` | Never collected. |
| `previousOrganization`, `previousTitle`, `organizationChangeDate` | Job-change detection is enrichment. |
| `city`, `region`, `country`, `location` | Our `location` is one free-text attribute; splitting it into three fields a consumer files as structured geography would be inventing precision. |
| `segments`, `tags` (contact) | `member.created` fires before either exists. `member.updated` names their changes in the native family’s optional label deltas. |
| `firstActivityDate`, `lastActivityDate`, `firstSeenSource`, `lastActivitySource` | Not on the native event they are rendered from; ask `GET /v1/members/{id}`. |
| `externalActivityUrl` | Not every connector gives one, and a field that is present for GitHub and absent for Slack reads as a bug. |
| the `member` block's profile (activity) | `activity.created` carries ids and no profile. The block is the contact link and the ids behind it — enriching it would mean a profile read per activity on the path a two-hundred-thousand-row backfill takes. |

`commonRoomContactLink`, `commonRoomOrgLink` and `commonRoomActivityUrl` point
at **OCMGR** pages, and are absent when `OCMGR_PUBLIC_URL` is not set:
a link a consumer cannot open is worse than a field they already tolerate
missing. There is no per-activity page, so an activity's link is the member
whose feed it is in.

`commonroom.contacts-matching` — their "contacts that meet criteria", a daily
sweep per segment — has its renderer and its contract test and **nothing emits
it yet**. A daily job per segment per workspace needs a scheduled read across
workspaces. The sweeper's event-log grant exposes only ids, ordering and
publication eligibility metadata; it cannot read event bodies or error text.
Poll `ocmgr segments status` until it lands.

### Versioning

A breaking change to a payload is a new topic (`member.merged.v2`), never a
redefinition of an existing one. `specversion` is in the body rather than only
in a header because the subscriber that cannot be redeployed on our schedule is
exactly the one that needs to branch on it.

## What events do and do not carry

Three rules, and they are enforced in code rather than promised here.

**Ids and shapes, not people.** Every payload carries the ids you need to ask
`GET /v1/members/{id}` for the rest, with a credential you can revoke. A display
name (`name`, `handle`, `company`, `title`) rides along because an event whose
subject cannot be named is one a human cannot act on.

**Contact details and location are off by default, per workspace.** Email
addresses, profile URLs, avatar URLs and `location_city` / `location_country`
(and a combined `location` an older profile may hold) are held back unless
`events_include_personal_data` is on. Sinks render through the same gate
(`eventProfile`), so an event body and a CRM record agree on what may leave
(user test 2026-11-07, F-events-5). `profile_fields` still names a changed
`location_city` with the setting off; the value is what is held back.
That includes an account id that is itself an address (`primary_email:…` from a
CSV or Common Room mapping): `identity.created` carries it as `external_id`
masked, `primary_email:a***@acme.io`, on `list_events` and to every destination.
To turn the setting on:

```sh
ocmgr workspace settings set --events-include-personal-data
# or: PATCH /v1/settings {"events_include_personal_data": true}
```

The reason is worth stating plainly, because "it is only a webhook" is how this
goes wrong. A payload does not stay in the webhook: it lands in the subscriber's
request log, their queue, their retry store, their error tracker and their
vendor's delivery log — downstream copies of which `redact_member()` cannot reach, and all of
which the customer, not us, is answerable for. The default is the one that keeps
an erasure request answerable.

The gate is applied when the row is **written**, not when it is published. An
event already in `outbound_events` cannot grow an address later because somebody
flipped the switch, and turning it off does not rewrite what is already there.

**A one-person organisation is named only with it on.** An organisation is
derived from any non-freemail domain, however few people use it, so a vanity
`ada-lovelace.com` becomes an organisation called "Ada Lovelace" whose domain is
half of one person's address. With the setting off, `organisation.created` and
`organisation.updated` for an organisation with at most one person in the
community (your own staff and erased people left out) leave out `key`, `name`,
`domain` and `github_login`, and keep `organisation_id`, `kind` and the counts.
`organisation.dissolved` leaves them out whenever the setting is off, because
nobody is left in it. The fields are absent rather than null, so check for them:

```json
{"specversion":"v1","event_id":"…","workspace_id":"…","occurred_at":"…",
 "organisation_id":"018f0000-0000-7000-8000-000000000080","kind":"email_domain"}
```

With personal event data enabled, an identifying one-person event records its contributor privately. Erasing that member removes the four identifying fields from attributable event history. Its dissolution still carries the organisation ID for subscribers to clear their copies. A memberless event whose contributor cannot be established also omits the four fields.

The `organisation.updated` that reports a second person carries the name, so a
subscriber keyed on `organisation_id` fills it in then. `get_organisation` with
a read credential always returns it. The Common Room render needs a name, so it
sends no `commonroom.organization` for a withheld organisation. Every
`organisation.*` event is recorded through `recordOrganisationEvents`, and
`recordEvents` refuses one that is not (ADR 0017's 2026-10-27 amendment, in
[the decision index](decisions/README.md)).
Organisation sinks follow the same rule; see
[sinks.md](sinks.md#a-one-person-organisation-is-not-sent).

**Never message text.** OCMGR does not store what people said (ADR
0007), so no event can carry it.
`activity.created` gives you the type, the place and the time.

`member.redacted` is the sharpest case: it carries the member id and the
identity ids and nothing else at all. An event announcing a deletion must not be
a surviving copy of what was deleted.

## Polling `GET /v1/events`

```sh
curl -s -H "Authorization: Bearer ocmgr_live_…" \
  "localhost:3000/v1/events?after=0&limit=100" | jq '.events[] | {topic, position}'
```

| Parameter | |
|---|---|
| `after` | A position: oldest first, everything recorded after it. `0` is the start of the log. The polling read. |
| `cursor` | Newest first, from the previous newest-first page's `nextCursor`. Not with `after`. |
| `topic` | One topic. |
| `status` | `pending`, `published`, `failed` or `unpublished` — where the row is in *our* publishing, not in a destination's delivery. |
| `since` | ISO 8601; a filter: events that *occurred* after this instant. Not a cursor. |
| `limit` | Default 50, max 500. |

Every event carries a `position`: where it sits in the log in the order the
log was **committed** in. To poll, start with `after=0` (or with the
`position` of the newest event, from one newest-first page with `limit=1`, to
skip the history), page until `nextCursor` is absent passing it back as
`after`, remember the `position` of the last event you processed, and pass
that as `after` next time. Nothing recorded after it is skipped and nothing
is returned twice, however late it was recorded or however long the
transaction that recorded it took to commit.

Do not poll on `occurredAt` or `since`. `occurredAt` is when the change
happened, not when it was recorded: an activity carries its source's own
timestamp (a Slack message from 12:00 ingested at 12:30 says 12:00), and a
merge's is read before its transaction commits. A poller that remembered the
newest `occurredAt` it had seen skipped every event recorded later with an
earlier one. `since` stays as a filter, for a time window.

Why the position is gap-free (CF-eiviqgeg): each transaction that records
events draws a number (`event_commits.seq`) as it commits, under a
per-workspace lock that is held until its commit is visible, so the next
transaction draws a higher number only after this one can be read. A row a
later poll sees therefore always sits after every row an earlier poll saw. A
transaction's insert time is not that order — a long transaction inserts
early and commits late — and transaction ids are not either across a
`pg_dump` restore, which starts them again from the bottom while a sequence
is restored where it was. Events recorded before migration 0161 come first,
in `occurredAt` order.

Upgrading a poller: a `cursor` issued before 0161 is refused with `USAGE` as one
this endpoint did not issue. Do not restart from `after=0`, which returns the
whole log again. Take the newest position with `GET /v1/events?limit=1`
(`events[0].position`) and, before continuing from it, bridge the gap: events
recorded between the poller's last read before the upgrade and that position
are behind it. Read them newest first with `since=<the last occurredAt it
processed>`, following `nextCursor` until the events are ones it has already
processed, then continue with `after=<the position>`. `since` cannot see an
event whose `occurredAt` is older than that (the skip this change removes), so
a poller that must not miss one either replays from `after=0` and deduplicates
on `id`, or accepts that window once. A poller still passing the newest
`occurredAt` as `since` keeps skipping late-recorded events; `since` is a time
filter, not a cursor.

`read` scope. A key that reads `/v1/members` reads this.

## CLI, REST and MCP

| MCP tool | CLI | REST |
|---|---|---|
| `list_destination_types` | `ocmgr events destination types` | `GET /v1/destinations/types` |
| `get_destination` | `ocmgr events destination show` | `GET /v1/destinations/{id}` |
| `create_destination` | `ocmgr events destination create` | `POST /v1/destinations` |
| `update_destination` | `ocmgr events destination update` | `PATCH /v1/destinations/{id}` |
| `delete_destination` | `ocmgr events destination delete` | `DELETE /v1/destinations/{id}` |
| `enable_destination` | `ocmgr events destination enable` | `POST /v1/destinations/{id}/enable` |

| `disable_destination` | `ocmgr events destination disable` | `POST /v1/destinations/{id}/disable` |
| `rotate_destination_secret` | `ocmgr events destination rotate-secret` | `POST /v1/destinations/{id}/rotate-secret` |
| `list_delivery_attempts` | `ocmgr events attempts` | `GET /v1/events/attempts` |
| `get_delivery_attempt` | `ocmgr events attempt show` | `GET /v1/events/attempts/{id}` |
| `retry_event_delivery` | `ocmgr events retry` | `POST /v1/events/{eventId}/retry` |

### Switching a destination off and on

Webhook and queue destinations hold matching events for 72 hours while off.
The disabled card says **“Events older than 72 hours won't be kept.”**
`get_destination` and `list_destinations` return `held: {count, oldestAt, keepHours: 72}`;
`count` is an upper bound from the local event log. Events already attempted at
that destination are excluded before sending. This also covers queued events
recorded shortly before disable: at least 15 minutes, extended to the oldest
pending publication at disable, with a 72-hour maximum and the destination's
creation time as a lower bound. A disable discovered by a destination read or
a worker sweep uses the full retained 72-hour window, even if it just happened:
publishing may already have emptied the local backlog without delivery finishing.
This window uses our current time, so a delivery service's disable clock being
ahead or behind does not shorten it. Times refer to recording, not source activity time.

```sh
ocmgr events destination disable DESTINATION_ID --json
ocmgr events destination show DESTINATION_ID --json
ocmgr events destination enable DESTINATION_ID --held deliver --json
# Or explicitly discard the catch-up:
ocmgr events destination enable DESTINATION_ID --held skip --json
```

REST accepts `{ "held": "deliver" }` or `{ "held": "skip" }` on the enable route;
the `enable_destination` tool takes the same field. Omitting it with a positive
candidate count returns `USAGE` with the count, oldest age and both choices.
Settings asks in a dialog. Skip records an audit count; deliver records the
choice durably and starts a paged catch-up on the worker's next sweep.
Skip: events created while it was disabled are never delivered to it. A retry
of an earlier event, already scheduled before you disabled it, may still complete.
Skip is final for that hold. Before enabling, Datum installs a delivery filter
fence using the decision's database timestamp. It also stops future fan-out of
pre-disable events to this destination, including late commits, ordinary queued
publishes, replays and manual retries; other destinations are unaffected. A
missing timestamp fails the fence too. Repeated skips never lower an existing
fence. If the filter update fails, the destination stays disabled and the saved
decision is retried. Deliver clears the filter before enabling and before
catch-up; enabling without a held decision leaves the filter alone.

Every published event carries `metadata.datum_created_at`, the event's database
creation time as fixed-width UTC text with six fractional digits, not its source
occurrence time. Standard Webhooks exposes it as `webhook-datum_created_at`
(the underscore is intentional). Receivers should allow this additional header.
Skip adds its fence to a destination filter as a separate `$and` term. The
term also requires `metadata.datum_fence` to be absent, which marks it as
Datum's. Deliver removes only marked terms, wherever a later edit moved them,
and keeps any keys you added beside them. An unmarked fence is removed only
when its time is exactly one of that destination's own earlier skip decisions.
A filter you set yourself is never changed, even if it compares
`datum_created_at`.

Deliver can send an event twice if ordinary publishing races catch-up. To
remove duplicates, use the original event ID: `event_id` in a native payload,
or `id` in a Common Room compatibility body. Do not use the catch-up transport
ID.
Only the chosen destination is targeted. A recorded send is not repeated when
the worker restarts. History includes `cancelled_by_disable`, skips, expiry,
and uncertain delivery acceptance; an individual held record can be retried
unless its hold was skipped.
Per-event held history is kept until 30 days after the hold resolves. Resolution
requires enable (or a later disable superseding it), completion of automatic
work and a 72-hour scan for late commits. Unresolved holds remain retained.
The hourly retention sweep deletes at most 20,000 receipts, keeping each outcome
count on the permanent hold record; it never removes the decision audit. Manual
recovery reopens the hold and its retention period. Once per-event history
expires, its local retry entry is no longer available.
A delivery already in flight or not yet present in history can race catch-up;
receivers should continue deduplicating by the payload's original event ID.
Claude routines retain their existing local delivery behavior.

## Running the events profile

Outpost delivers to the destinations subscribed at delivery time. A destination
created later does not establish a separate publication boundary.

### Publication cutover

Release A installs the table, view and compatibility triggers, then copies history
through `events.publications_backfill` in paced, resumable 1,000-row transactions.
Release B requires completed progress for every nonempty workspace and verifies
completeness with a per-workspace covering-index anti-join. It can repair at most
10,000 stragglers across the whole database; it never bulk-copies history at deploy.
Missing progress on an empty workspace is recorded complete, allowing fresh installs.
An existing incomplete receipt fails even for an empty workspace. A refusal names
the job and `get_ops_status` → `publicationsBackfill` / `ocmgr jobs status --json`.
Let A finish, then retry B. FORCE RLS and all compatibility triggers remain enabled.
The next migration drops only the four obsolete partial indexes, concurrently.

For one release, `outbound_publication_legacy_update` forwards only explicit
updates of legacy publication columns to `outbound_publications`, using an upsert.
This preserves completion from an owner copied before migration even if it resumes
after the delivery service's deduplication window. Current publishers never update
those legacy columns, so they incur no compatibility-trigger calls or body writes.
There is no reverse trigger; publication-table triggers never update the ledger.
The old `outbound_first_delivery_body` and `outbound_changed_delivery_body` triggers
remain active for old workers and erasure. Historical unknown or changed body
markers survive forwarding. This is forward compatibility, not an old-binary
rollback bridge: new publication state is not copied back.

Both worker generations send the outbound event UUID as the native Outpost event
ID (`publish.ts`, `outpost.ts`). Outpost v1.10.0's
`internal/publishmq/eventhandler.go` keys publish idempotency on that ID.
`internal/config/config.go` defaults `PUBLISH_IDEMPOTENCY_KEY_TTL` to 3600 seconds;
`internal/services/builder.go` applies it to the publish handler. Keep the same
Redis/deployment namespace and TTL during mixed-version overlap to suppress
concurrent duplicate sends. The durable compatibility trigger, rather than that
finite TTL, preserves a late old worker's state. Retire old binaries before the
later contract removes the bridge, legacy marker triggers and unused columns;
[the contract inventory](deviations/outbound-publications.md) lists them.

### Delivery concurrency

Compose and Fly allow up to eight concurrent delivery attempts **per Outpost
delivery process**. Destinations share those slots, so a slow destination can
occupy several. Deliveries may arrive out of order at any setting.

On the three-destination Fly fan-out run, raising concurrency from one to eight
increased observed throughput from 22.7 to 52.5 webhooks per second per
destination.

For a running Compose stack, set `DELIVERY_MAX_CONCURRENCY` to a positive
integer in `deploy/.env` and run
`docker compose -f deploy/docker-compose.yml --profile events up -d --no-deps outpost-delivery`.
For Fly, set the variable in the Outpost Machine's deployment configuration
and redeploy Outpost. Set it to `1` to restore the upstream default. Each
process's egress proxy sizes its connection ceiling from the same value.

### Delivery egress policy

Delivery works under `OCMGR_EGRESS_PRIVATE=deny`, the hosted default and the
default for the events image in Compose. Two boundaries make that true: one on
the app's calls to the delivery service, and one on the delivery service's
calls to destinations (CF-bpxdzlff, ADR 0017).

**The app reaches exactly one operator origin.** Under deny, OCMGR's events
client may reach the origin `OUTPOST_URL` names (scheme, host and port) and no
other private address. The origin is admitted when `serve`, `worker` or a CLI
command starts, from the environment; `OUTPOST_URL` is operator configuration
and never tenant input. The admission belongs to the events client alone: a
webhook URL, connector base URL or any other tenant-supplied URL equal to that
origin is still refused. Redirects from it are refused. `ocmgr doctor --json`
reports the admitted origin under `egress_private`, and the `outpost` check
says the service was reached through the operator-configured origin.

**Outpost's own traffic goes through a filtering proxy.** As OCMGR runs it, the
pinned Outpost v1.10.0 binary has no private-destination restriction of its own:
its webhook transport accepts a private URL. Outpost's opt-in guard (1.8 and
later) covers webhook destinations only and is not what this boundary relies
on. Since 1.8 the webhook transport no longer follows redirects, so a 3xx answer
is a failed attempt; the hookdeck transport still follows them. The events image built
from `deploy/events/Dockerfile.outpost` therefore starts
`deploy/events/egress-proxy.mjs` on `127.0.0.1:3128` before Outpost, and points
Outpost at it: `DESTINATIONS_PROXY_URL` for webhook delivery, which Go
applies to every destination including loopback, and through which RabbitMQ
(and Kafka, which is not offered under deny) open their broker connections as
`CONNECT` tunnels, and `HTTP_PROXY`/`HTTPS_PROXY`
(with `NO_PROXY` empty) for its other HTTP clients. The proxy:

- listens on loopback only, and forwards plain HTTP and `CONNECT` tunnels for
  HTTPS, nothing else;
- resolves each destination itself and refuses it unless every address is
  public: RFC 1918, CGNAT (`100.64.0.0/10`), loopback, link-local and the
  `169.254.169.254` metadata address, ULA (`fc00::/7`, which includes Fly's 6PN
  `fdaa::/16` and AWS's `fd00:ec2::254`), unspecified, multicast, broadcast,
  documentation ranges, and IPv4-mapped or -embedded IPv6 spellings of any of
  them. The classifier is a copy of `@ocmgr/egress`'s, held to it by a test;
- connects to the address it checked, so the name cannot be re-resolved to a
  different address between the check and the connection;
- checks every request on its own, so each redirect hop, which is a new
  request through the proxy, is checked again;
- resolves through c-ares with a timeout, not the system resolver's small
  thread pool, so one destination's slow name server cannot stall the others;
- treats a destination that answers with something it cannot pass back (an
  invalid status, an upgrade) as that destination's failed attempt, and never
  passes a destination's own `x-envoy-*` headers through;
- holds at most `OCMGR_EGRESS_PROXY_MAX_CONNECTIONS` upstream connections at
  once. Unset, the ceiling sits above what Outpost's own connection pools can
  hold for its `DELIVERY_MAX_CONCURRENCY` (592 for the eight this stack sets):
  a CONNECT tunnel holds its slot until it closes, and Outpost keeps up to 512
  idle tunnels warm for 90 seconds, so a smaller ceiling fills with idle tunnels
  and delays every delivery to another host. The proxy logs a warning when an
  explicit value is below that. A request past the ceiling waits for one to
  close rather than being refused:
  Outpost reads a refusal from its proxy as the proxy's fault and redelivers
  without end, and a failed attempt would be charged to a destination that did
  nothing wrong. A client that gives up while it waits leaves the queue.

It does not restrict ports: a public destination on any port is allowed.

A refused delivery is recorded as a failed attempt with code
`network_unreachable` (a private address) or `dns_error` (a name that does not
resolve), and appears in `ocmgr events attempts` like any other failure.
Nothing is retried forever and nothing reaches the destination. Each Outpost
container's first log line names its mode, before any migration it runs on
start; under deny the proxy's listening line follows once migration is done:

```sh
docker compose -f deploy/docker-compose.yml --profile events logs outpost-delivery | grep -E -m2 'egress mode|ocmgr-egress-proxy: listening'
# prints: ocmgr-outpost: egress mode deny: delivery goes through the egress proxy on 127.0.0.1:3128
# prints: ocmgr-egress-proxy: listening on 127.0.0.1:3128; refusing private, loopback, ...
```

The image treats any value other than exactly `allow` as deny. Outpost is not
started without the proxy: the supervisor exits 1 if the proxy cannot bind.
`migrate` runs unchanged, since it touches only Postgres and Redis, and a lone
`--version` or `--help` goes straight to Outpost and prints only its output. With
`OCMGR_OUTPOST_MIGRATE_ON_START=1`, which Fly's `outpost.yaml` sets in place of
a release command, a serving container first runs `migrate apply --yes`, retried
four times with backoff, without the proxy, and starts Outpost only once that
succeeds.
A serving container is one started with no arguments or with `serve` among
them (`--debug serve` migrates too); under that setting any other argument list
is refused with exit 2 rather than started unmigrated.
Compose keeps its one-shot `outpost-migrate` service and does not set it.

**A failed worker restarts the process.** Outpost v1.10.0 reconnects RabbitMQ
consumers and restarts failed workers. Recovery budgets bound when `/healthz`
escalates to 503; restarts continue after exhaustion with ±20% jitter.
The process can therefore remain up while reporting failure. Fly's health checks only report it, and Compose restart policies
act on process exit. So under deny the same supervisor also asks
Outpost's `/healthz` on `API_PORT` every 10 seconds (CF-qxwxwpte). Once it has
answered healthy, 60 seconds of unhealthy answers (a 503, a refused connection
or no answer) stop Outpost with SIGTERM, and the supervisor exits 1. The restart
policy then restarts it: `always` on Fly, and `unless-stopped` in Compose. A
process still starting is not unhealthy, for up to five minutes: one that has
not answered healthy at all by then is stopped the same way, since a worker
that fails in its first seconds would otherwise never be watched. A stop the
platform asks for is passed to Outpost as before. The supervisor's log says when the
watch is armed and why it stopped Outpost:

```sh
flyctl logs --app ocmgr-fly-test-outpost --no-tail | grep 'ocmgr-egress-proxy: health:'
# prints: ocmgr-egress-proxy: health: http://127.0.0.1:3333/healthz answered healthy; asking every 10s, ...
```

Under `allow` there is no outer supervisor or health watch: upstream worker
restarts continue after budget exhaustion when configured. Monitor 503s and
investigate persistent failure; an operator can restart the process if needed. The [worker recovery recommendation](#worker-recovery-recommendation)
explains the defaults and why all existing safeguards remain.

**What the boundary covers, and what it does not.** It governs HTTP(S) and
`CONNECT` tunnels sent through it: webhook destinations, `hookdeck`
destinations, which post only to fixed public endpoints, and `rabbitmq`
destinations, whose broker connection (AMQP, or AMQPS with `tls`) is a tunnel
through the proxy since 2026-11-18. A private broker is refused exactly like a
private webhook, the operator's own internal RabbitMQ included, and recorded
as a failed attempt with `network_unreachable`. The other queue and cloud
transports (Kafka, Azure Service Bus, SQS, Kinesis, Pub/Sub, S3, EventBridge,
Cloudflare Queues) open their own connections, which an HTTP proxy cannot see;
Kafka also tunnels through it, but franz-go's broker discovery through a proxy
has not been reviewed, so it stays outside. Under deny the app therefore lists
only `webhook`, `hookdeck` and `rabbitmq` in `ocmgr events destination types`,
refuses to create, re-enable or retry any other type, refuses a webhook URL or
RabbitMQ `server_url` that resolves to a private address when it is saved (the
proxy checks it again on every connection), and refuses the operator portal,
which could create any type. Each RabbitMQ destination holds one long-lived
tunnel, which counts against the proxy's connection ceiling
(`OCMGR_EGRESS_PROXY_MAX_CONNECTIONS`, 592 by default at eight deliveries at once,
with 64 of headroom above Outpost's HTTP pools); raise it on an instance with
many RabbitMQ destinations. Disabling a destination is always allowed.
A queue destination created while delivery was allowed would keep delivering
from inside Outpost, where nothing refuses it, so under deny the app disables
every enabled destination of another type in a workspace before that
workspace's first publish, and checks again every five minutes; a publish whose
check fails is retried rather than sent. Disabling keeps the destination and its
history, and enabling it again needs `allow`. The per-publish check cannot
reach two things on its own: retries Outpost scheduled for such a destination
before the upgrade, which fire without a publish, and a destination created
behind the app's back with the delivery service's own key for a workspace that
is not publishing. So the first `events.sweep` each worker process runs, within
a minute of it starting, walks every workspace (their ids only, through the
sweeper role) and disables those too, creating no tenant for a workspace that
has none. Each sweep enqueues its publishing first, then walks for at most 30
seconds, and re-arms itself five seconds later to continue from the last
workspace it asked about, so a large instance is walked in slices without
holding up publishing. The walk
first asks the delivery service's health check, and reads only its own JSON
"not found" as "no tenant": an `OUTPOST_URL` with the wrong path answers 404 to
everything, and is refused rather than taken as an instance with no tenants;
that failure's log line carries a `hint` naming `OUTPOST_URL`. A
slice that fails is logged and tried again by the next sweep from the same
place, and the log line `events: delivery boundary enforced across workspaces`
(or `… across a slice of workspaces` while it continues) names what it
disabled. A retry that fires before the walk reaches its workspace is the
residual. When
`doctor` has `DATABASE_URL`, its `outpost` check asks about every workspace the
same way, without disabling anything, and fails naming each enabled one as
`workspace/destination (type)`; without it, it checks the `OCMGR_WORKSPACE`
workspace alone. Disable them before the upgrade where you can.

**Hookdeck destinations and loopback.** Outpost's `hookdeck` transport has no
proxy setting of its own. It uses `HTTP_PROXY`/`HTTPS_PROXY`, which Go never
applies to `localhost` or a literal loopback address. Its URL is fixed
(`https://hkdk.events/<id>`), so it can reach loopback only if Hookdeck itself
redirects there, and such a redirect would be followed without the proxy to the
delivery container's own listeners: the proxy, which refuses a request that is
not absolute-form, and Outpost's API on port 3333 where the container serves it
(`SERVICE=all`, as on Fly), whose routes need the admin key such a request does
not carry. A redirect to any other private address still goes through the proxy
and is refused. Hookdeck is a trusted third party, so this is recorded rather
than worked around here; closing it needs an Outpost option that sends the
hookdeck client through the proxy or refuses cross-host redirects.

The proxy is a network boundary for delivery traffic. It is not a sandbox
for untrusted code, and it does not govern Outpost's own connections to its
Postgres, Redis and RabbitMQ, which are not HTTP. An HTTP-based dependency
Outpost is configured to use on a private address, such as an OpenTelemetry
collector, is refused under deny; the shipped topologies use none.

**Queue destinations are an operator's explicit exception.** An instance
under deny that needs queue transports sets `OCMGR_QUEUE_DESTINATIONS=allow`.
Every surface then offers, creates, enables and retries SQS, Kinesis,
Service Bus, Pub/Sub, Kafka, S3, EventBridge and Cloudflare Queues destinations, the hosted Destinations screen shows
the full type picker (`list_destination_types` answers `webhooksOnly: false`,
which follows this switch rather than whether the instance is hosted), and the
app no longer disables them before a publish. Webhooks still go through the
proxy (and so does RabbitMQ, so a private broker is still refused) and the
portal is still refused. Those transports have no egress boundary, so a queue destination can point at a private address; `doctor`
reports it as a warning on `egress_private`, never a failure. Its detail ends
`Warning: queue destinations allowed by OCMGR_QUEUE_DESTINATIONS=allow; queue
transports have no egress boundary`. Unset, the switch follows
`OCMGR_EGRESS_PRIVATE`: allowed under `allow`, refused under deny. `deny`
refuses them whatever the egress policy.

**`allow` is the escape hatch.** On a trusted self-host installation that
delivers to private integrations (a webhook receiver on the same network, a
queue destination), set `OCMGR_EGRESS_PRIVATE=allow` in `deploy/.env`. The
events image then starts Outpost without the proxy, and the app offers every
destination type. It also lifts the private-egress guard from every connector,
enrichment and OAuth path in the app, so it is not a hosted setting.

**Set it once, for both.** An empty `OCMGR_EGRESS_PRIVATE` means different
things to the two images: the app resolves it to the self-host default,
`allow`, while Compose starts the events image with `deny`. The app then offers
queue types and accepts a private webhook URL at save time that the proxy
refuses at every send. `doctor`'s `egress_private` check warns when
`OUTPOST_URL` is set and the policy is not: its detail ends `Warning:
OCMGR_EGRESS_PRIVATE is unset, so this process runs allow while the events
image in deploy/docker-compose.yml defaults to deny`. Set `deny` or `allow` in
`deploy/.env` and restart the app and the profile.

**Upgrading from an image without the proxy.** Stop the old consumers, deploy
the new image under deny, and set nothing else: `OUTPOST_URL` and the admin key
keep their values. Events recorded while delivery was paused stay in the log;
whether history is sent is the explicit recovery described below. For the
Compose stack:

```sh
docker compose -f deploy/docker-compose.yml --profile events stop outpost outpost-delivery outpost-log
docker compose -f deploy/docker-compose.yml --profile events ps --status running
docker compose -f deploy/docker-compose.yml --profile events up -d --build --force-recreate
docker compose -f deploy/docker-compose.yml --profile events logs outpost-delivery | grep -E -m2 'egress mode|ocmgr-egress-proxy: listening'
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
```

The second command should list no Outpost API, delivery or log process before
the third starts the new ones. On Fly, stop every Machine in the Outpost app
(`flyctl machine list --app YOUR_OUTPOST_APP`, then `flyctl machine stop`),
deploy `outpost.yaml`, and read the mode line from `flyctl logs --app
YOUR_OUTPOST_APP --no-tail`. Keep RabbitMQ and Redis volumes and messages; do
not purge queues or remove volumes. An installation that removed `OUTPOST_URL`
from the app while delivery was paused puts back the value it had.

On a hosted instance the profile is the operator's to run, and the Destinations
screen says so instead of printing the commands below: `list_destinations`
answers `hosted: true` beside `configured: false`, and a customer sees "Event
delivery is not switched on for this instance yet". Everything is still
recorded; `list_events` reads the log until delivery is on. Starting the profile
starts automatic publishing from its first database registration of a successful delivery probe; it
does **not** flush the recorded backlog. Preview and publish history explicitly
with `ocmgr events publish --since <iso> --dry-run --json`, then omit `--dry-run`.
An install upgrading to this behavior while it delivers keeps delivering what is
pending; one that never published anything establishes its boundary on the first
successful sweep after the upgrade, and earlier pending history requires this
same explicit recovery.

To switch delivery on for the first time:

```sh
# The six secrets and OUTPOST_URL, written into deploy/.env. Re-runnable: it
# never rewrites a value the file already has.
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/deploy:/env" \
  --entrypoint ocmgr ${OCMGR_IMAGE:-ocmgr:local} \
  doctor --init --with-events --out /env/.env --json

# The app first, so `migrate` puts OUTPOST_POSTGRES_PASSWORD on the database
# role Outpost logs in as. Then the profile.
docker compose -f deploy/docker-compose.yml up -d app
docker compose -f deploy/docker-compose.yml --profile events up -d --build

docker compose -f deploy/docker-compose.yml exec -T app ocmgr events destinations --json
# → {"configured": true, "destinations": []}
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json | jq '.[] | select(.name == "outpost")'
```

The profile adds `outpost` (three processes from one image — `api`, `delivery`
and `log` — plus a one-shot `migrate`), `redis` and `rabbitmq`. Outpost's log
storage is **the app's own Postgres** under `search_path=outpost`, so the
profile adds no fourth thing to back up. Redis and RabbitMQ exist only inside
this profile and never touch the base stack.

Every secret has no default and compose refuses to start without one. That is
the same treatment `POSTGRES_PASSWORD` gets and for a sharper reason: the admin
key can redirect a community's events.

**`OUTPOST_AES_SECRET` is the one to back up.** It encrypts the destination
credentials Outpost holds — your customers' webhook signing secrets and queue
keys — and losing it means every destination has to be entered again.

### Workspace UUID case on upgrade

OCMGR now uses the lowercase workspace UUID as the Outpost tenant ID. Older
versions could create a separate tenant when a CLI or MCP caller supplied an
uppercase or mixed-case workspace UUID. Those tenants and their destinations
and delivery history are not moved automatically.

If your installation used such IDs, follow the single
[coordinated tenant case cutover](#coordinated-tenant-case-cutover): inventory,
receiver agreement, publisher pause and retry drain, dual-key handling,
replacement verification, legacy disablement and checked resume or rollback.
OCMGR provides no automatic tenant migration.

### What Outpost can reach in the database

`search_path=outpost` is a convenience, not a boundary. The privilege is:

**Outpost connects as `ocmgr_outpost`**, a role whose entire grant in the
database is `USAGE, CREATE` on the `outpost` schema. It is `NOBYPASSRLS`,
`NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, and holds no privilege on any table
outside that schema — not `members`, not `observations`, not `auth_user`, not
pg-boss's queue. Migration 0039 creates it; the schema itself is migration
0034's, and stays owned by the migrating role, so Outpost can make tables in it
and cannot drop it. `packages/db/test/outpost-role.test.ts` logs in as the role
and asserts every one of those.

It used to be `${POSTGRES_USER}` — the postgres image's superuser — which meant
a third-party container held BYPASSRLS over every tenant's rows in order to
write a delivery log (CF-lrtgmhpp). If you are upgrading an install that ran the
`events` profile before this release, the delivery-log tables in `outpost` are
owned by that superuser; `ALTER TABLE … OWNER TO ocmgr_outpost` for each,
before upgrading, preserving every table and its history. Do not drop the
schema or delivery logs to resolve ownership.

**The password is applied by the app, not by the profile.** A migration cannot
know a password, and one that shipped in this repository would be a published
password on every install — so the role is created `NOLOGIN` and `ocmgr
migrate` runs `ALTER ROLE ocmgr_outpost LOGIN PASSWORD` from
`OUTPOST_POSTGRES_PASSWORD` on every boot, under the same advisory lock as the
migrations. That is why the app container is restarted *before* the profile
comes up, and why rotating the password is: edit `deploy/.env`, `up -d app`,
`--profile events up -d`. `doctor`'s `outpost` check reads the role back and
fails when it is a superuser, when it cannot log in, and when
`OUTPOST_POSTGRES_URL` names a role that does not exist.

Setting `OUTPOST_POSTGRES_URL` yourself overrides all of this — point Outpost at
a separate Postgres if you would rather. `doctor` says "not checked" for a host
that is not this one rather than guessing.

#### Restoring Outpost delivery tables

For a full backup of the shared Postgres database, `ocmgr backup` records the
source owners of `outpost.events`, `outpost.attempts`, `outpost.schema_migrations`
and their attached partitions in the `outpost` schema. Full restore and
`restore-test` use that evidence to return the delivery tables to their
source role, including a custom Outpost login. PostgreSQL restores the schema
and operator-created tables under the target restoring owner. A separate
Outpost database needs its own backup and restore.

For an older manifest, mixed source ownership or a renamed local role, pass
`--outpost-role` with the login that the restored Outpost services will use.
The role must already exist with `USAGE, CREATE` on `outpost` and must be a
restricted role distinct from the schema owner. Set the login password through
the usual separate credential setup before starting the services.

If the transfer failed after `pg_restore` succeeded, keep the restored database
offline. A DBA can finish the transfer there. Connect the private libpq service
`restore-dba` to that database. Set `OUTPOST_OWNER` to its intended restricted
Outpost role and `MANIFEST` to the original sidecar. The Compose default is
`ocmgr_outpost`. Confirm the role has `USAGE, CREATE` on `outpost`. The check inspects every
role it can assume, including privileges inherited by each. It rejects core and
analytics relation grants, creation rights in protected schemas, role administration
and PostgreSQL predefined roles. A renamed role needs those schema privileges from
the DBA. The cluster also needs the original roles named by the dump’s grants
for `pg_restore` itself to succeed.

```sh
PGSERVICE=restore-dba psql -X -v ON_ERROR_STOP=1 -v owner="$OUTPOST_OWNER" <<'SQL'
BEGIN;
SET LOCAL search_path = pg_catalog;
SELECT EXISTS (
  with protected_schemas as (
    select oid from pg_namespace
    where nspname in ('public','ops','pgboss','drizzle','analytics','analytics_private')
  )
  select from pg_roles r join pg_namespace n on n.nspname = 'outpost'
  where r.rolname = :'owner' and has_schema_privilege(r.oid, n.oid, 'USAGE')
     and has_schema_privilege(r.oid, n.oid, 'CREATE')
     and not exists (
       select from pg_roles p
       where pg_has_role(r.oid, p.oid, 'SET') and (
         p.rolsuper or p.rolbypassrls or p.rolcreaterole or p.rolcreatedb or p.rolreplication
         or pg_has_role(p.oid, n.nspowner, 'USAGE')
         or exists (select from pg_roles b where b.rolname ~ '^pg_' and pg_has_role(p.oid, b.oid, 'USAGE'))
         or exists (select from pg_auth_members m where m.member = p.oid and m.admin_option)
         or exists (select from protected_schemas s where has_schema_privilege(p.oid, s.oid, 'CREATE'))
         or exists (
           select from pg_class c join protected_schemas s on s.oid = c.relnamespace
           where case
             when c.relkind = 'S' then has_sequence_privilege(p.oid, c.oid, 'USAGE,SELECT,UPDATE')
             when c.relkind in ('r','p','v','m','f') then
               has_table_privilege(p.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
               or has_any_column_privilege(p.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
               or case when current_setting('server_version_num')::int >= 170000
                       then has_table_privilege(p.oid, c.oid, 'MAINTAIN') else false end
             else false end
         )
       )
     )
) AS owner_ok \gset
\if :owner_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'Choose a restricted Outpost owner with the expected schema grants'; END $$;
\endif
WITH RECURSIVE delivery(oid) AS (
  SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'outpost' AND c.relkind IN ('r','p')
     AND c.relname IN ('events','attempts','schema_migrations')
  UNION
  SELECT c.oid FROM delivery d JOIN pg_inherits i ON i.inhparent = d.oid
    JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'outpost' AND c.relispartition AND c.relkind IN ('r','p')
)
SELECT format('ALTER TABLE ONLY outpost.%I OWNER TO %I', c.relname, :'owner')
  FROM delivery d JOIN pg_class c ON c.oid = d.oid
 WHERE pg_get_userbyid(c.relowner) <> :'owner'
\gexec
COMMIT;
SQL
ocmgr doctor --verify-restore "$RECOVERY_DATABASE_URL" --manifest "$MANIFEST" --outpost-role "$OUTPOST_OWNER" --json
```

`RECOVERY_DATABASE_URL` must identify the same restored database.
Check that the report says `ok: true` and complete the
[post-restore erasure procedure](hosting.md#reapply-erasures-before-reopening-a-restored-database)
before reopening services.

### Operator portal (self-host only)

`ocmgr events portal --json` and `create_destinations_portal` issue admin-only
workspace portal links, subject to the existing hosted/private-egress restriction.
Agent subscriptions live in separate deterministic (workspace, principal) tenants;
a workspace portal token cannot reach an agent destination. No API_JWT_SECRET
rotation is needed. Customer `*` subscriptions mean every topic in their workspace
tenant and are never rewritten. MCP envelopes are published only to principal
tenants. Legacy development agent destinations found in a workspace tenant are
cleaned up without modifying customer destinations. See [MCP Events](mcp-events.md).

### Delivery retention

Outpost's pinned API supports event reads and retries, but no per-event delete
or expiry operation. Its v1.10.0 TTL setting still only supports ClickHouse; setting
that variable on our Postgres stack would silently leave bodies forever.
`deploy/events/retain.sh`, in the optional `outpost-retention` container and
Fly retention app, explicitly expires `outpost.events` and `outpost.attempts`
after **14 days**, every minute. On upgrade, existing rows already older than
14 days are eligible on the first sweep. Attempts contain a second copy of the event;
expiry uses their original `event_time` as well as attempt time, so a retry
cannot extend retention. Transactions have statement/lock timeouts and failures
are reported without SQL, URLs or credentials.

Each sweep attempts to create empty daily UTC ranges from today−14 through
today+3 as partitions named `events_pYYYYMMDD` / `attempts_pYYYYMMDD`. New leaves use
`autovacuum_vacuum_scale_factor=0.02`, `autovacuum_vacuum_threshold=1000` and
`autovacuum_vacuum_insert_scale_factor=0.05`, matching the separate leaf-settings
reconciler. The runtime and retention login must be the same table owner, so
new leaves inherit usable ownership without expanding grants. No new secret or
core migration is needed; these vendor tables do not use `db.sweeper()` or core
RLS policies. The owner/schema boundary and checked partition bounds enforce
this separate transport-retention path.

Up to twenty old leaves per table are atomically detached and dropped per sweep.
Eligibility uses the attached partition's actual upper bound, strictly before
`now() - interval '14 days'`, not its name. The default remains a catch-all for
old timestamps and clock skew. PostgreSQL 17 [forbids concurrent detach with a
default partition](https://www.postgresql.org/docs/17/sql-altertable.html), so
this uses ordinary detach/drop in one transaction, without `CASCADE`. Each DDL
operation has a five-second lock timeout, NOWAIT parent/leaf lock acquisition
and a one-second statement budget. Busy operations roll back and retry next
sweep. A dependent view keeps its leaf attached, and a conflicting leaf name
or range defers that day. Both cases are logged and other leaves can proceed.
Row expiry continues even if partition maintenance fails. A session
advisory lock prevents overlapping retention containers from doing DDL together.
Creation/drop notices and deferrals accompany the deleted-row counts.

**Partition creation is atomic, including future days.** Days already containing
rows in default stay there until bounded expiry empties them. No payload is
truncated or moved. Preparation adds a `NOT VALID` exclusion, validates it,
creates the leaf and removes the exclusion in one transaction. The validated
check lets PostgreSQL skip the second default scan during leaf creation. An
error, timeout or retention crash rolls back the exclusion, so an outage
cannot leave a future day rejecting writes. Cleanup does not depend on another
sweep, writer startup or a deadline monitor.

Validation holds an exclusive lock, so creation runs only while default is at
most 32 MB and stays inside the one-second statement budget. The size check
runs before probing for rows and again after acquiring the locks. Exclusive locks
are never queued: up to fifty NOWAIT attempts, 10 ms apart. Larger defaults
continue using bounded row retention. Deleting expired rows does not necessarily
shrink the heap, so large existing defaults may not convert automatically;
this path does not promise online conversion of a multi-gigabyte default.

It also deletes in **bounded batches** — a thousand rows at a time, at most fifty
batches per sweep, each its own transaction, the same shape `oauth.sweep` uses
(ADR 0026). One unbounded `DELETE` would be all-or-nothing under the statement
timeout: the first sweep of an install that has been delivering for months
would run out of time, roll back, and be retried identically every minute
forever, so nothing would ever expire and the 14-day bound below would quietly
stop being true. A backlog therefore drains over as many sweeps as it takes,
about 50,000 rows a minute per table, and a sweep that hits the cap is a
healthy sweep. This is transport-log expiry,
not deletion of OCMGR observations or audit history. No core migration is needed.

Parent queries cover populated defaults, expired rows in the oldest partial UTC
day, any old leaf whose drop was deferred, and retries in recent partitions whose
`event_time` has expired, so the cutoff stays a rolling fourteen days rather than
keeping an extra boundary day. With healthy minute-by-minute sweeps, most rows
in a daily partition expire by row deletion as that cutoff advances. Dropping
the leaf then reclaims its heap and indexes. After downtime, dropping a fully
expired leaf can remove its remaining rows in bulk.

The process uses the existing restricted `ocmgr_outpost` role. It cannot access
core tenant tables. `EVENT_LOG_RETENTION_DAYS: "14"` is explicit in both deployment
configurations and the script refuses any other value. Compose health checks
fail when no sweep succeeds for three minutes. Inspect it with:

```sh
docker compose -f deploy/docker-compose.yml logs --tail 10 outpost-retention
```

For an external `OUTPOST_POSTGRES_URL`, override the retention service's
`PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and `PGPASSWORD` to the same restricted
database in a private Compose override file. The normal profile shares the
existing database. Backups and downstream receiver copies have their own
retention obligations; this process only bounds the online delivery log.

Since 1.6 the publisher cache includes credentials in its key. After rotation, or an
admin update of `credentials.secret`, the next delivery uses the new key.
Update the receiver immediately; requests already in flight can still carry
the previous signature. Our live test keeps a warm publisher, changes only
credentials and verifies each next delivery before the old one-minute TTL.
OCMGR permits the supplied `secret` only on the admin update path; rotation
controls remain internal and all ordinary reads continue to withhold it.

### Verify the local profile

After `doctor --init --with-events` and starting the compose profile:

```sh
OCMGR_EVENTS_LIVE=1 pnpm --filter @ocmgr/events test test/compose-live.test.ts
```

The opt-in test reads the local `deploy/.env` without printing credentials,
starts a local receiver, checks every topic's Standard Webhooks signature,
retries a delivery, verifies that the next delivery uses the rotated secret
without a cache-expiry wait, and expires synthetic old event/attempt copies
while preserving a recent record. The receiver uses Docker Desktop's
`host.docker.internal`; Linux operators must map that host to the host gateway
in the delivery service. That receiver is a private address, so run this suite
with `OCMGR_EGRESS_PRIVATE=allow` in `deploy/.env`; under deny every delivery
to it is refused and recorded as `network_unreachable`, which is the boundary
working. Ordinary tests never enable this suite.

## Tuning log retention throughput

The expiry age stays fixed at 14 days, and every range below only makes the
sweep *faster*: the two batch numbers start at their defaults and go up, the
pause starts at its default and goes down. There is no setting that slows
retention below the default, because a slower sweep is a 14-day bound that is
no longer true. Set these optional values in `deploy/.env`, then recreate the
retention service:

| Variable | Default | Allowed range | Meaning |
|---|---|---|---|
| `EVENT_LOG_RETENTION_BATCH_SIZE` | 1000 | 1000–10000 | Rows per committed batch |
| `EVENT_LOG_RETENTION_MAX_BATCHES` | 50 | 50–1000 | Batches per table per sweep |
| `EVENT_LOG_RETENTION_INTERVAL_SECONDS` | 60 | 1–60 | Pause after each sweep |

```sh
docker compose -f deploy/docker-compose.yml --profile events up -d --force-recreate outpost-retention
docker compose -f deploy/docker-compose.yml logs --tail 20 outpost-retention
```

Check for `Delivery log retention completed (14 days)` and the removed-row
counts. Increase batch count first; each statement still has a 60-second
budget and a 5-second lock timeout. More throughput uses more database capacity.
The container's health check reads the *last completed sweep*, and fails once
that is more than 180 seconds old — so a raised `EVENT_LOG_RETENTION_MAX_BATCHES`
draining a real backlog reports unhealthy while it works. Nothing depends on
that health state; put the knob back once the log has caught up.
The Fly retention app accepts the same environment variables. A failed batch
rolls back and the next sweep retries it; no core observations or audit rows
are affected.

## Destination screen reference and screenshots

The committed references show [the list](screenshots/event-destinations-list.png),
[the create form](screenshots/event-destinations-create.png), and
[the detail screen](screenshots/event-destinations-detail.png).

To reproduce them, use a local disposable workspace with the events profile
running, one existing destination and an owner session. Follow the local
[sign-in steps](setup.md), and save the session cookie as a private file
containing `name=value`. Use sample data: visible destination URLs and delivery
IDs will appear in the images. No new destination is submitted by the script.

Build the web app and start the local instance as described above. From the
repository root, set `BASE` to its address and `DESTINATION_ID` to the ID from
`ocmgr events destinations --json`, then run:

```sh
BASE=http://127.0.0.1:3000 COOKIE_FILE=/path/to/private-cookie \
  DESTINATION_ID=<destinationId> ONLY=event-destinations \
  OUTPUT_DIR=../../docs/screenshots pnpm --filter @ocmgr/web shoot
```

`OUTPUT_DIR` is resolved from the script's working directory. The script waits for the loaded list, create form and detail
controls and writes `event-destinations-{list,create,detail}.png` at 1600×1000
with a 2× pixel ratio. Review all three images before committing explicit paths.

### Explicit recovery before the first worker sweep

`ocmgr events publish` can run without a worker. After a successful delivery
probe, it uses the same instance availability time as the automatic sweep
(CF-cozourjq). A workspace created after delivery became available starts at its
own creation, so events recorded before its first recovery remain eligible.
REST `POST /v1/events/publish` and MCP `publish_events` use the same rule. A dry
run never probes or writes a boundary.

The first database registration after a successful probe captures the database
time, preserving microseconds. Upgrades reuse the earliest existing workspace
boundary. This durable instance timestamp also covers an empty instance before
its first workspace exists, and is retained through full backup and restore.
Hourly decision overlays cannot replace it. Events already marked unpublished retain their original boundary; recover
the intended history explicitly:

```sh
ocmgr events publish --since 2026-10-01T00:00:00Z --dry-run --json
ocmgr events publish --since 2026-10-01T00:00:00Z --json
```

Replace the example instant with the start of the history you intend to send;
repeat bounded batches until none remain. The internal availability read uses
the existing restricted sweeper capability; tenant database grants are unchanged.

## Upgrade Outpost 1.2 to 1.6 (CF-flypabvs)

### Migration review

Reviewed the complete `internal/migrator` diff from upstream `v1.2.0` to
`v1.6.0` (`27ebb35`), including Redis's registry and implementation. Recorded
check: `git diff --name-status v1.2.0 v1.6.0 -- internal/migrator` in a separate
upstream checkout lists exactly the four SQL files below (up and down for each
backend). There are no changed existing migrations, Redis migrations, new
payload tables, sequences, functions, indexes or backfills in this interval.
The changes shipped in 1.5.0; 1.3.0, 1.4.0, 1.4.1 and 1.6.0 add none.

| Migration | Populated database and operational cost | Privilege and reversal |
|---|---|---|
| [Postgres 000011_attempt_latency](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/migrator/migrations/postgres/000011_attempt_latency.up.sql) | Transactional `ALTER TABLE attempts ADD COLUMN latency_ms integer`, nullable, with no default. Historical rows read NULL. No heap rewrite, scan, index build or backfill; metadata change on the parent and its partitions. Takes ACCESS EXCLUSIVE locks, so stop every Outpost reader and writer, including retention, and finish long transactions on the `outpost` schema first. Normally brief once locks are obtained; lock waits and partition count determine duration, not row count. The migrator has `lock_timeout=0`; our role's `statement_timeout=30s` bounds a blocked statement. A blocked child partition fails after about 30 seconds, leaving version 11 dirty and no `latency_ms` column; use the guarded recovery below, not a blind restart. | Migration 0034 creates `outpost`; 0039 grants `ocmgr_outpost` USAGE/CREATE and sets `search_path=outpost`. The role already owns its tables and partitions and can ALTER them. No new grant or OCMGR migration needed. Upstream down drops the column transactionally (ACCESS EXCLUSIVE), losing collected latency values. Do not run it for an application rollback: the additive column can remain. |
| [ClickHouse 000004_attempt_latency](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/migrator/migrations/clickhouse/000004_attempt_latency.up.sql) | Adds `latency_ms Nullable(UInt32)` to the deployment-prefixed attempts table. Metadata ALTER, historical values NULL; no data backfill or synchronous part rewrite. Takes ClickHouse table metadata locks; wait time depends on concurrent operations. Not executed in OCMGR's Postgres topology. | Uses the existing ClickHouse operator's ALTER privilege; PostgreSQL grants/search_path do not apply. Down drops the column and loses latency history. ClickHouse DDL is not a PostgreSQL-style transactional rollback. |

The migration changes no retained payload location: `outpost.events.data` and
`outpost.attempts.event_data` / `response_data` remain the copies governed by
`deploy/events/retain.sh`. Existing installations whose tables are still owned
by an earlier superuser must transfer ownership to `ocmgr_outpost` before this
upgrade; inspect ownership and transfer only the Outpost objects, without
dropping tables, schema, tenants, queues or volumes. The schema itself stays
owned by the OCMGR migrating role. An owner must investigate a dirty upstream
migration before using any force-version operation; never advance the version
without checking the actual column and migration outcome.

### Migration blockers and dirty version 11 recovery

Stop **every Outpost reader and writer**, API, delivery, log, retry scheduler,
retention, standalone migrators, reporting connections and long transactions
on the `outpost` schema. Retention normally adds eighteen daily leaves per table
beside the default (occupied legacy days may initially have fewer). The recovery
SQL uses `pg_partition_tree` and recursive parent locking, so it covers every
leaf, not just the original defaults; the blocker check examines all sessions.
Stop retention during upgrades so it cannot add or remove leaves concurrently.
A read of a child partition holds a lock that blocks
`ALTER TABLE` on the parent. The migrator has `lock_timeout=0`, under the
role's `statement_timeout=30s`: a blocked child causes failure after roughly
30 seconds, leaving **version 11 dirty with no `latency_ms` column**. Stopping
writers alone is insufficient. Keep all processes paused through recovery.

Use existing private libpq service definitions: `outpost-operator` is the
operator's database login with visibility of all sessions; `outpost` logs in as
`ocmgr_outpost` to the same database. Passwords belong in the secret manager or
0600 `.pgpass`, never connection strings in argv or command output. Run from
the repository root. The preflight deliberately refuses any open client
transaction in this database, or any other `ocmgr_outpost` connection. Have its
owner commit/roll back and disconnect (do not terminate arbitrary sessions),
then repeat until the command exits zero with no session rows:

```sh
PGSERVICE=outpost-operator psql -X -v ON_ERROR_STOP=1 -f deploy/events/check-migration-blockers.sql
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 -c 'SELECT current_user; SHOW statement_timeout; SHOW lock_timeout;'
# Expect ocmgr_outpost, 30s, 0 before invoking the migrator.
```

If `migrate apply --yes` failed, first inspect the version and the **parent and
all child partitions**, while stopped. Do not clear a dirty flag just to make
startup pass. Upstream `migrate unlock` clears a Redis lock, not PostgreSQL's
dirty marker. This exact recovery applies only to the timed-out transactional
migration 11 from a previously clean version 10:

```sh
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT version, dirty FROM outpost.schema_migrations;
SELECT t.relid::regclass AS relation, a.attname, format_type(a.atttypid,a.atttypmod) AS type,
       a.attnotnull, a.atthasdef
FROM pg_partition_tree('outpost.attempts') t
LEFT JOIN pg_attribute a ON a.attrelid=t.relid AND a.attname='latency_ms' AND NOT a.attisdropped;
SQL
# Require exactly (11, true) and NULL attribute fields for EVERY relation.
PGSERVICE=outpost-operator psql -X -v ON_ERROR_STOP=1 -f deploy/events/check-migration-blockers.sql
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 -f deploy/events/recover-latency-migration.sql
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 -c 'SELECT version, dirty FROM outpost.schema_migrations;'
# Must now be exactly (10, false), the last completed migration.
docker compose -f deploy/docker-compose.yml --profile events run --rm --no-deps outpost-migrate
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 <<'SQL'
SELECT version, dirty FROM outpost.schema_migrations;
SELECT t.relid::regclass AS relation, a.attname, format_type(a.atttypid,a.atttypmod) AS type,
       a.attnotnull, a.atthasdef
FROM pg_partition_tree('outpost.attempts') t
LEFT JOIN pg_attribute a ON a.attrelid=t.relid AND a.attname='latency_ms' AND NOT a.attisdropped;
SQL
# Require (11, false), latency_ms integer, attnotnull=false, atthasdef=false on every relation.
```

The recovery script locks the version table and attempts tree and refuses
anything except one dirty version-11 row and an absent column everywhere.
It resets to the last completed version 10 so migration 11 actually runs again;
marking 11 clean without the column would skip the required DDL. A present
column, different version, or unexplained schema difference requires manual
investigation, not this reset. It changes no delivery rows or history. On Fly,
after the SQL recovery, use the manual Outpost deploy below to re-run the
migrator on startup; verify the same schema before starting OCMGR.

`apps/api/test/outpost-migration-recovery-live.test.ts` holds a real child read
lock against PostgreSQL 17, runs the real 1.6 migrator, verifies the timeout and
dirty/no-column state, executes this recovery as `ocmgr_outpost`, re-runs the
migration and checks the clean nullable column. It also proves refusal when
the version is already clean or the column is present.

### Worker recovery recommendation

Enable `SUPERVISOR_RESTART_WORKERS=publishmq,deliverymq,logmq,retrymq` in both
Compose and Fly's checked-in configuration. Empty disables the opt-in; Compose
preserves an explicitly empty setting. `doctor` validates the worker names.
Upstream defaults escalate health after five startup restarts or a 120-second
recovery window (with no recovery attempt-count limit). These budgets bound
health escalation, not restarts: restarts continue after exhaustion. Backoff
doubles from 1 second to a nominal 60-second cap with ±20% jitter; after
exhaustion it remains 60 seconds with ±20% jitter (48–72 seconds between runs,
plus the time each run takes). See the [upstream restart implementation](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/worker/restart.go). Only workers running in that service are affected. The optional upstream
`SUPERVISOR_STARTUP_MAX_ATTEMPTS`, `SUPERVISOR_STARTUP_MAX_DURATION_SECONDS`,
`SUPERVISOR_RECOVERY_MAX_ATTEMPTS`, `SUPERVISOR_RECOVERY_MAX_DURATION_SECONDS`
and per-worker overrides exist, but are not needed by the shipped configuration.
Do not configure unlimited recovery: a permanently broken worker would remain
HTTP 200 indefinitely.

1.5 adds RabbitMQ resubscription; 1.6 adds supervisor restarts and retrying queue
client initialization. While recovering within budget `/healthz` is
`degraded`/200; after exhaustion it is `failed`/503. Our proxy watches HTTP
status, so it allows that recovery window and still exits after 60 seconds of
503. Keep its five-minute startup deadline, Fly `always` and Compose
`unless-stopped`, migrate-on-start retries and the unchanged-broker deploy
check. None is removed: recovery does not cover a hung health server, proxy
failure, migration connectivity or every permanently failed worker. Under
`allow` there is still no outer watchdog, so monitor failures and restart a
persistently failing process when needed; budget exhaustion does not stop retries. No running Fly configuration is changed by
this repository update; the owner chooses when to apply this default.


### Read-only check for tenant IDs differing only by case

Before deployment, run `deploy/events/check-tenant-case.mjs` with Node 22 and
`redis-cli`, or use the Compose Redis container. Supply the existing password
as `REDISCLI_AUTH` from your secret manager (do not echo it or put it in argv):

```sh
node deploy/events/check-tenant-case.mjs --redis-container "$(docker compose -f deploy/docker-compose.yml ps -q redis)"
# External/private Redis, through your existing authorized connection:
node deploy/events/check-tenant-case.mjs -- -h REDIS_HOST -p 6379 -n 0
# Cluster: supply EVERY primary in ONE invocation (shared connection options after --).
node deploy/events/check-tenant-case.mjs --primary redis-a:6379 --primary redis-b:6379 --primary redis-c:6379 -- --tls
# Add --tls and --user USER if required. A DEPLOYMENT_ID needs --deployment ID.
```

Arguments after `--` are allowlisted connection options only: `-h`, `-p`, `-s`,
`-n`, `--user`, `--tls`, `--sni`, `--cacert`, `--cacertdir`, `--cert`, `--key`,
`--tls-ciphers`, `--tls-ciphersuites`. All except `--tls` require a separate
value. Commands, password/URI options and operational modes (including `--eval`,
`--cluster`, `--pipe`, `-x`, `--rdb`, `--bigkeys` and `-c`) are refused before
launching redis-cli. Use `REDISCLI_AUTH` for the password, never argv.

Output is `{collisions: [{canonicalId, tenants: [{id, destinations}]}],
consistentSnapshot: false}`. Counts include enabled and disabled destinations
in each tenant's summary hash. It scans every tenant hash, including retained
deleted-tenant tombstones; a duplicate with zero destinations still matters.
It never reads destination credentials or bodies. Only SCAN, HGET of `id`, and
HLEN are used; Redis Search is not needed (the tenant-list API returns 501 on
our plain Redis). For Redis Cluster, pass every primary with repeated
`--primary HOST:PORT` (IPv6: `[ADDRESS]:PORT`). The command aggregates all
per-primary inventories before filtering collision groups; separate invocations
lose cross-primary collisions. Obtain the complete primary list from your Redis
operator; discovery is not automatic. Do not reshard during the check. A missing
primary makes the inventory incomplete; a redirect or unreachable node fails the
whole report. Shared TLS/user options follow `--`; container mode is single-node
only and cannot be combined with `--primary`. Host, port and socket overrides
(`-h`, `-p`, `-s`) are also refused with `--primary`, so a shared socket cannot
silently route every scan to one node. SCAN is not a transaction: pause changes
or run twice and compare before deciding. A failed query exits nonzero and
prints no partial report. No Fly connection or inventory was read during this
upgrade's implementation.

Canonicalisation is already in `packages/cli/src/context.ts` (`requireWorkspace`),
`packages/mcp/src/stdio.ts`, `apps/api/src/mcp.ts` and
`packages/db/src/tenant.ts`: valid workspace UUIDs become lowercase before
external use; `packages/cli/test/context.test.ts` (fix commit `af4793e6`) covers the previously distinct
uppercase Outpost tenant. The subsequent client-boundary fix `9e925dff` also
canonicalises UUIDs in every `packages/events/src/outpost.ts` operation,
including direct library callers; `packages/events/test/workspace-case.test.ts`
covers those paths while preserving non-UUID tenant identifiers. These fixes
prevent new case variants; they do not rename historical Redis keys.

### Coordinated tenant case cutover

This is the **single authoritative procedure** for historical UUID-case tenants.
Keep both tenant IDs and delivery history. Never delete/merge tenants or rename
Redis keys, copy encrypted credentials, or replay previously received event IDs.
Use bash for the commands and functions below. Run this after the server/SDK
upgrade during a separate agreed pause, or keep
the upgrade pause in place. The commands below use the shipped Compose topology;
on Fly use the Machine pause/resume commands below and the same checks through
your authorized database/Redis/broker connections. Stop on any failed check.

1. **Inventory before changing anything.** Save the read-only report and the
   normal encrypted database/Redis backups. For a cluster, use every `--primary`
   in one run as above. Set `LEGACY_TENANT` to the exact case from the report and
   `LEGACY_ID` to one destination ID. Repeat per affected destination. Existing
   `OUTPOST_URL` is the reachable private origin (for example `http://127.0.0.1:3333`). `OUTPOST_ADMIN_CURL` names an
   existing 0600 curl config containing the admin Authorization header; keep
   secrets out of argv and output. These raw inventory files are private:

   ```sh
   umask 077
   CUTOVER_DIR=$(mktemp -d)
   node deploy/events/check-tenant-case.mjs --redis-container "$(docker compose -f deploy/docker-compose.yml ps -q redis)" > "$CUTOVER_DIR/tenants.json"
   jq -e '.consistentSnapshot == false and (.collisions | length > 0)' "$CUTOVER_DIR/tenants.json"
   LOWER_TENANT=$(printf '%s' "$LEGACY_TENANT" | tr '[:upper:]' '[:lower:]')
   outpost() { curl --fail --silent --show-error --config "$OUTPOST_ADMIN_CURL" -H 'Content-Type: application/json' "${OUTPOST_URL%/}/api/v1$1" "${@:2}"; }
   outpost "/tenants/$LEGACY_TENANT/destinations" > "$CUTOVER_DIR/legacy.json"
   jq '[.[] | {id, type, topics, disabled_at}]' "$CUTOVER_DIR/legacy.json"
   # Run these two reads only if the report includes an existing lowercase tenant.
   # If absent, create it in step 4; other read errors stop the procedure.
   outpost "/tenants/$LOWER_TENANT/destinations" > "$CUTOVER_DIR/lower.json"
   jq '[.[] | {id, type, topics, disabled_at}]' "$CUTOVER_DIR/lower.json"
   ```

2. **Agree the window with every affected receiver owner.** Record the intended
   endpoints/topics, exact old-to-new mapping, rollback owner, backup reference,
   window and receiver approval in a private plan. Agree receiver commands for
   installing and verifying two signing secrets, verifying a test event's
   signature/receipt and restoring old-only acceptance. There is no universal
   receiver CLI: `RECEIVER_CTL` below must name the receiver owner's actual
   executable wrapper implementing those operations, not an OCMGR command.
   Do not proceed until every receiver has approved and its checks are ready.

   ```sh
   "$EDITOR" "$CUTOVER_DIR/plan.json"
   jq -e '.backup_reference and .window and (.receivers | length > 0) and
     all(.receivers[]; .approved == true and .rollback_owner and .legacy_id and .topics)' "$CUTOVER_DIR/plan.json"
   test -x "$RECEIVER_CTL"
   "$RECEIVER_CTL" preflight --plan "$CUTOVER_DIR/plan.json"
   ```

3. **Pause publishers and drain legacy retries before changing keys.** Stop
   every OCMGR API, worker/pieces process, terminal publisher and external
   publish-queue producer. Leave Outpost delivery/log/retry consumers running
   to drain existing work with the old keys. The recipe deliberately requires
   the entire deployment to drain (stronger than just the legacy tenant).
   Queues must be empty including delayed/invisible retries, unacknowledged
   work and dead letters; a quiet attempt list alone is not proof. This path
   drains rather than cancels: if draining cannot finish, keep the pause and
   investigate/reschedule the window. Do not purge shared queues or remove
   Redis task entries. Keep receiver deduplication enabled throughout.

   Use bash for these shell functions. `RSMQ_PREFIX` is `rsmq:` without a
   deployment ID, or `DEPLOYMENT_ID:rsmq:` with one; use the actual namespace.
   In a different topology substitute the broker vhost and authenticated Redis
   connection (and query the owning primary for each key). Never accept a
   missing queue metadata key as proof of a drained deployment.

   ```sh
   docker compose -f deploy/docker-compose.yml stop app
   docker compose -f deploy/docker-compose.yml ps --status running
   # Also stop separately managed workers/producers and verify their process lists.
   RSMQ_PREFIX=rsmq:
   redis_read() { docker compose -f deploy/docker-compose.yml exec -T -e REDISCLI_AUTH redis redis-cli --raw "$@"; }
   assert_drained() {
     docker compose -f deploy/docker-compose.yml exec -T rabbitmq rabbitmqctl list_queues -q --formatter=json name messages_ready messages_unacknowledged > "$CUTOVER_DIR/queues.json" || return 1
     jq -e 'length > 0 and all(.[]; .messages_ready == 0 and .messages_unacknowledged == 0)' "$CUTOVER_DIR/queues.json" || return 1
     test "$(redis_read EXISTS "${RSMQ_PREFIX}deliverymq-retry:Q")" = 1 || return 1
     test "$(redis_read ZCARD "${RSMQ_PREFIX}deliverymq-retry")" = 0 || return 1
     test "$(redis_read ZCARD "${RSMQ_PREFIX}deliverymq-retry-dlq")" = 0
   }
   assert_drained
   # Repeat until drained, then stop consumers and recheck to close the handoff race.
   docker compose -f deploy/docker-compose.yml --profile events stop outpost-delivery outpost-log
   docker compose -f deploy/docker-compose.yml --profile events ps --status running
   assert_drained
   ```

4. **Prepare dual-key acceptance, then create missing replacements under the
   lowercase tenant.** Confirm that the receiver retains the old secret while
   the new one is provisioned. Use owner-held destination credentials and
   subscriptions from the plan, not encrypted fields copied between tenants.
   Leave legacy destinations enabled but inert while all publishers and
   consumers are paused. Reuse an already-correct lowercase destination instead
   of creating a duplicate. The one-shot CLI does not start an embedded worker.
   Its create response contains a one-time secret: redirect it to a private
   file, and pass that file to the receiver's secret-store integration.

   ```sh
   "$RECEIVER_CTL" prepare-dual-key --plan "$CUTOVER_DIR/plan.json"
   "$RECEIVER_CTL" verify-old-key --plan "$CUTOVER_DIR/plan.json"
   docker compose -f deploy/docker-compose.yml run --rm --no-deps -T --user "$(id -u):$(id -g)" -v "$CUTOVER_DIR:/cutover:ro" app --workspace "$LOWER_TENANT" events destination create --file /cutover/destination.json --json > "$CUTOVER_DIR/replacement.json"
   NEW_ID=$(jq -er '.destination.id' "$CUTOVER_DIR/replacement.json")
   docker compose -f deploy/docker-compose.yml run --rm --no-deps -T app --workspace "$LOWER_TENANT" events destination show "$NEW_ID" --json
   "$RECEIVER_CTL" install-new-key --response-file "$CUTOVER_DIR/replacement.json"
   "$RECEIVER_CTL" verify-dual-key --plan "$CUTOVER_DIR/plan.json"
   ```

   Prepare `destination.json` with the [creation schema](#add-a-webhook) before
   running create. For a receiver that cannot accept two keys, do not use this
   dual-key path: arrange a separate receiver-specific stopped cutover and its
   rollback checks before continuing. No delivery may run while it accepts
   neither the currently active old key nor the new test key.

5. **Controlled verification, with publishers still paused.** Start only
   delivery/log consumers. Send exactly one fresh, agreed test event per
   replacement, targeted to its new destination with automatic retries off.
   The example uses an owner-approved `sample.json` object for a subscribed
   `TEST_TOPIC`. Never use a historical event ID or bulk `events publish` for
   this test. A publish acknowledgement alone is not verification.

   ```sh
   docker compose -f deploy/docker-compose.yml --profile events up -d --no-deps outpost-delivery outpost-log
   docker compose -f deploy/docker-compose.yml --profile events ps --status running
   TEST_ID=$(node -e 'console.log(require("node:crypto").randomUUID())')
   jq -n --arg id "$TEST_ID" --arg tenant "$LOWER_TENANT" --arg dest "$NEW_ID" --arg topic "$TEST_TOPIC" --slurpfile data "$CUTOVER_DIR/sample.json" '{id:$id, tenant_id:$tenant, destination_id:$dest, topic:$topic, eligible_for_retry:false, data:$data[0]}' > "$CUTOVER_DIR/test-event.json"
   outpost /publish -X POST --data-binary "@$CUTOVER_DIR/test-event.json" > "$CUTOVER_DIR/publish.json"
   "$RECEIVER_CTL" verify-receipt --event-id "$TEST_ID" --require-valid-signature
   docker compose -f deploy/docker-compose.yml run --rm --no-deps -T app --workspace "$LOWER_TENANT" events attempts --event "$TEST_ID" --destination "$NEW_ID" --json > "$CUTOVER_DIR/attempts.json"
   jq -e '.attempts | any(.[]; .status == "success")' "$CUTOVER_DIR/attempts.json"
   ```

6. **Disable legacy destinations, never delete them.** Only after the receiver
   confirms the new signature and the matching attempt succeeds, disable every
   legacy delivery path from the approved mapping. OCMGR canonicalises UUIDs,
   so use the direct Outpost API with the exact legacy tenant spelling here.
   Preserve the raw responses privately; display only ID and disabled state.

   ```sh
   outpost "/tenants/$LEGACY_TENANT/destinations/$LEGACY_ID/disable" -X PUT > "$CUTOVER_DIR/disabled.json"
   outpost "/tenants/$LEGACY_TENANT/destinations/$LEGACY_ID" | jq -e '{id, disabled_at} | select(.disabled_at != null)'
   assert_drained
   ```

7. **Resume only after every replacement passes, every legacy destination is
   disabled and queues remain drained.** Keep both secrets accepted until all
   in-flight requests are finished; then retire old-only acceptance through the
   receiver's checked procedure. Preserve `events_delivery_since`, existing
   event IDs and history; the normal pending stream resumes, with no manual
   historical replay. Repeat the inventory: both tenant IDs can remain because
   the report counts disabled destinations too. Verify active paths separately.

   ```sh
   "$RECEIVER_CTL" verify-cutover --plan "$CUTOVER_DIR/plan.json"
   outpost "/tenants/$LEGACY_TENANT/destinations" | jq -e 'all(.[]; .disabled_at != null)'
   assert_drained
   docker compose -f deploy/docker-compose.yml up -d --no-deps app
   docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
   # Resume separately managed publishers/workers only after these gates pass.
   docker compose -f deploy/docker-compose.yml exec -T app ocmgr --workspace "$LOWER_TENANT" events attempts --destination "$NEW_ID" --json
   node deploy/events/check-tenant-case.mjs --redis-container "$(docker compose -f deploy/docker-compose.yml ps -q redis)" > "$CUTOVER_DIR/tenants-after.json"
   jq '.collisions' "$CUTOVER_DIR/tenants-after.json"
   ```

**If verification fails at any stage, keep publishers paused and roll back.**
Stop consumers, disable the new destination, restore the receiver's old-key
acceptance, and re-enable legacy destinations. Check each state before allowing
legacy delivery again. Roll back the application/server pair together using the
[rollback procedure](#rollback-and-local-reproduction) if required. Current
OCMGR always publishes to lowercase: re-enabling a legacy tenant alone does
not redirect it. Resume only a previously verified publisher configuration
that targets the legacy tenant; otherwise remain paused and repair the new
path. Retain the failed test attempt and both tenant histories, and do not
replay the test or any previously received event ID.

```sh
docker compose -f deploy/docker-compose.yml --profile events stop outpost-delivery outpost-log
docker compose -f deploy/docker-compose.yml --profile events ps --status running
outpost "/tenants/$LOWER_TENANT/destinations/$NEW_ID/disable" -X PUT > "$CUTOVER_DIR/new-disabled.json"
outpost "/tenants/$LOWER_TENANT/destinations/$NEW_ID" | jq -e '{id, disabled_at} | select(.disabled_at != null)'
"$RECEIVER_CTL" restore-old-key --plan "$CUTOVER_DIR/plan.json"
"$RECEIVER_CTL" verify-old-key --plan "$CUTOVER_DIR/plan.json"
outpost "/tenants/$LEGACY_TENANT/destinations/$LEGACY_ID/enable" -X PUT > "$CUTOVER_DIR/legacy-enabled.json"
outpost "/tenants/$LEGACY_TENANT/destinations/$LEGACY_ID" | jq -e '{id, disabled_at} | select(.disabled_at == null)'
# Remain paused until the rollback publisher target and receiver checks are verified.
```

### Populated migration and retention verification

The opt-in `apps/api/test/outpost-upgrade-live.test.ts` starts the actual 1.2.0
migrator, inserts 2,002 events and 2,004 attempts (old and recent bodies), then
runs the 1.6.0 migrator as `ocmgr_outpost`. It asserts version 11 is clean,
legacy latency is NULL, all rows survive, both partition heap file identifiers
are unchanged, Outpost owns every delivery table, and the role cannot SELECT
core members. This proves no rewrite on the tested PostgreSQL 17 default
partitions; installations with additional partitions or lock contention can
have different elapsed times.

Running the shipped `retain.sh` under that login removes 2,001 old events and
2,003 old attempts across multiple 1,000-row transactions, including a recent
retry carrying an old event and an old attempt carrying a recent event. The
recent event and attempt (including response body) survive; a second sweep
removes zero. Both payload tables and their daily/default partition children are checked;
there is no new payload table in 1.6. The Fly retention YAML has no command
override: `Dockerfile.retention`'s `retain-delivery-logs` entrypoint is this same
script, with `EVENT_LOG_RETENTION_DAYS=14` and the restricted login. A repository
test checks that wiring. The partition lifecycle and populated-default cases
are covered by `apps/api/test/outpost-retention.test.ts`; restore ownership also
covers a non-default leaf. Database-backed tests and the load check must be run
on an isolated machine before merge.

### 1.6 proxy review: retain the existing boundary

Reviewed upstream [HTTP client](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/destregistry/httpclient.go),
[proxy transport](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/destregistry/providers/destwebhook/proxytransport.go),
[proxy chain](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/proxychain/proxychain.go),
[configuration](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/config/destinations.go)
and [pool sizing](https://github.com/hookdeck/outpost/blob/v1.6.0/internal/destregistry/connpool.go).

- `DESTINATIONS_PROXY_URL` adds CONNECT proxying for RabbitMQ and Kafka as well
  as webhooks. The deprecated `DESTINATIONS_WEBHOOK_PROXY_URL` still overrides
  it for webhooks. Our wrapper set that explicit single loopback proxy until
  2026-11-18, and now sets `DESTINATIONS_PROXY_URL` to the same proxy; upstream uses `http.ProxyURL` for the last hop, including localhost.
  A single proxy still receives absolute-form HTTP and CONNECT for HTTPS.
- Proxy chains tunnel through intermediate hops. A remote final proxy could
  resolve the destination beyond our DNS check, so adding a remote hop would
  require a new boundary review. No chain is configured here. The local proxy
  still requires every DNS answer to be public and connects to a checked IP;
  redirect requests re-enter the same check. Its private-address classifier,
  DNS timeout, pinned dial, refusal status/Envoy flags and connection limiter
  are unchanged. Upstream still classifies a 502/Envoy refusal as a destination
  failure and 401/403/407 as infrastructure failures.
- The webhook idle pool is still `clamp(32*C,512,max(4096,C))`, Hookdeck's is
  `max(C,2)`, and Go's idle timeout remains 90 seconds. Our bound still adds
  one active connection per delivery worker and 64 headroom: 579 at C=1.
  Existing connection-bound, saturation, DNS and redirect regressions remain
  applicable. Queue connections are not included in that sizing.
- The generic setting does not cover every provider. Hookdeck still uses the
  default HTTP transport's environment proxy; the previously documented
  literal-loopback redirect exception remains. AWS/GCP/Azure queue transports
  and the new provider types do not acquire a universal private-network guard.
  Our webhook/Hookdeck allowlist under deny and explicit queue exception stay
  unchanged (2026-11-18: RabbitMQ joined the allowlist once the wrapper moved
  to `DESTINATIONS_PROXY_URL`, which tunnels it through the proxy). The new S3, EventBridge and Cloudflare Queues types were exposed
  later (2026-10-17) on the same terms as the other queue transports: outside
  the boundary, offered only with `OCMGR_QUEUE_DESTINATIONS=allow`.
- `PUBLISH_PROXY_URL` is for an optional incoming RabbitMQ publish queue, not a
  replacement for delivery egress protection. Routing our private broker
  through this public-only proxy would refuse it. No internal broker proxy,
  NATS topology, unauthenticated pprof endpoint or new destination type is enabled.

Recommendation: retain the single local webhook proxy, HTTP(S)_PROXY handling,
`OCMGR_EGRESS_PRIVATE=deny`, DNS pinning and all connection bounds. Do not switch
to the generic setting or widen queue access in this upgrade. The owner may
commission a separate review for queue proxying; the presence of a proxy knob
alone does not establish the same boundary for those protocols.

Live acceptance against the wrapped 1.6 binary additionally sends to the
private local receiver, literal loopback and HTTPS metadata address under deny:
each is recorded as `failed` / `network_unreachable`, and the receiver sees
nothing. With recovery enabled, restarting the disposable broker preserves
the Outpost process start time and subsequent delivery and log history recover.
This proves that broker-restart scenario, not every supervisor exhaustion or
startup failure; the existing watchdog tests and safeguards remain.

### Versions and API compatibility

| Component | Before | Target | Selection |
|---|---|---|---|
| Outpost server | v1.2.0 | **v1.6.0** | Latest published 1.6.x on 2026-10-10; no later patch exists. |
| `@hookdeck/outpost-sdk` | 1.5.0 | **1.7.0** | [SDK release generated for the 1.6 API](https://github.com/hookdeck/outpost/releases/tag/sdks/outpost-typescript/v1.7.0); SDK and server numbering differ. |
| Upstream image index | old 1.2 digest | `sha256:36ed337bb1edf52b6b0130f87e9eef0b9c03187bfb85d946b4eeab5b7b602a28` | Resolved from Docker Hub using `docker buildx imagetools inspect hookdeck/outpost:v1.6.0`, covering amd64 and arm64. |

The [1.6 guide](https://hookdeck.com/docs/outpost/self-hosting/changelog/upgrade-v1.6)
and releases [1.3](https://github.com/hookdeck/outpost/releases/tag/v1.3.0),
[1.4](https://github.com/hookdeck/outpost/releases/tag/v1.4.0),
[1.4.1](https://github.com/hookdeck/outpost/releases/tag/v1.4.1),
[1.5](https://github.com/hookdeck/outpost/releases/tag/v1.5.0) and
[1.6](https://github.com/hookdeck/outpost/releases/tag/v1.6.0) were reviewed.

| Change | OCMGR handling |
|---|---|
| Embedded attempt destinations omit credentials and have generic config maps | SDK 1.7 parses `AttemptDestination`. We still return only the explicit attempt view; no credentials, config or receiver bodies. Full destination endpoints retain their typed config; our existing sensitive-field filtering remains. |
| Invalid event/attempt limits and cursors return 400 | Public attempt pages stay at twenty; internal sizes must be integers 1–1000. Opaque invalid cursors safely surface a delivery-service error instead of repeating page one. OCMGR's event-list pagination remains its own database API. |
| Deleted destination-path attempts return 404 | We already use global `/attempts` endpoints with tenant/destination filters and tenant checks. OCMGR archives by disabling; it never deletes a destination's history. |
| Retry distinguishes missing event/destination (404), disabled/nonmatching/no-prior-attempt (400) | The existing safe mapping preserves NOT_FOUND for validated service 404s and CONNECTOR for 400s. Regression tests cover each case without reflecting upstream error text. Workspace and erasure checks stay in front of retries. |
| JSON error envelopes, including 401/403/409 | Status-based safe classification remains; a validated service 404 is still distinguished from a wrong URL or proxy response. |
| RabbitMQ destination connection deadline | Connection establishment now shares `DELIVERY_TIMEOUT_SECONDS` (normally 5 seconds), replacing the separate 30-second connection timeout. Slow connections can fail sooner; check affected receivers during the window. |
| Invalid publish-queue messages are rejected rather than endlessly requeued | OCMGR publishes validated object payloads with configured topics through HTTP, not the optional external publish queue. Operators using that extra queue should configure its dead-letter exchange before upgrading. No publish queue or `PUBLISH_MAX_REDELIVERIES` override is added here. |
| Standard Webhooks provider consolidation in 1.4 | Standard headers/signatures verified live. Metadata uses only prefixed headers; we do not depend on former bare duplicates. Stock standard templates need no change; custom templates must use the reduced 1.4.1 Sprig allowlist. |
| Optional Redis TLS verification, proxy support, NATS and new destination types | Existing topology, TLS settings and eight-type OCMGR vocabulary retained. See the proxy review. No new queue or database service is introduced. |

All named REST/CLI/MCP operations keep their response shapes, scopes, audit,
erasure and egress checks. The signing-secret description and UI text now say
that the next delivery uses the new key; command-tree/OpenAPI/client artifacts
are regenerated for that wording (no new route, tool or command).

Treat the server and SDK as one release. An old SDK talking to 1.6 can fail
parsing attempts with `include=destination`; existing OCMGR calls do not request
that expansion, but stricter errors still change upstream behavior. A new SDK
talking to 1.2 does not confer credential-cache invalidation or recovery on the
old server. We do not promise either mixed pairing as a supported steady state.
An ordinary rolling deployment can expose these windows, and simultaneous
Outpost workers from both versions could sign with different keys after
rotation. Use the paused cutover below; avoid rotations and credential updates
until every old consumer has stopped. Requests already in flight may carry an
old signature, so coordinate receiver changes even with the new cache fix.

### Owner cutover: Compose

Choose a maintenance window, save database/Redis backups plus the existing AES
key through the normal secret-backup process, record the current OCMGR revision
and both image digests, and run the read-only tenant report first. Do not run
`doctor --init` to replace existing credentials. Keep Redis, RabbitMQ and all
volumes. These are operator commands, not commands run against an installation
by the upgrade's implementation:

```sh
# Pause application writers/publishers and ALL old Outpost consumers.
docker compose -f deploy/docker-compose.yml --profile events stop app outpost outpost-delivery outpost-log outpost-retention
# Include any independently deployed ocmgr worker/pieces processes in the pause.
docker compose -f deploy/docker-compose.yml --profile events ps --status running
# Build OCMGR (SDK 1.7.0) and the wrapped digest-pinned 1.6.0 image together.
docker compose -f deploy/docker-compose.yml --profile events build app outpost outpost-retention
# Apply the existing grants/password setup with one CLI migration.
docker compose -f deploy/docker-compose.yml run --rm --no-deps app migrate
# Resolve every reader/long transaction; this must exit zero with no session rows.
PGSERVICE=outpost-operator psql -X -v ON_ERROR_STOP=1 -f deploy/events/check-migration-blockers.sql
# Apply Outpost's own migrations exactly once while readers AND writers are stopped.
docker compose -f deploy/docker-compose.yml --profile events run --rm --no-deps outpost-migrate
PGSERVICE=outpost psql -X -v ON_ERROR_STOP=1 -c 'SELECT version, dirty FROM outpost.schema_migrations;'
# Require (11, false); on failure use the guarded dirty-version recovery above.
# Start delivery/retention first, then the application/publisher.
docker compose -f deploy/docker-compose.yml --profile events up -d --no-deps outpost outpost-delivery outpost-log outpost-retention
docker compose -f deploy/docker-compose.yml --profile events run --rm --no-deps app doctor --json
# Proceed only once the Outpost check succeeds; the app HTTP check is expected
# to be unavailable during this pause.
docker compose -f deploy/docker-compose.yml up -d --no-deps app
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
docker compose -f deploy/docker-compose.yml exec -T app ocmgr events destinations --json
docker compose -f deploy/docker-compose.yml exec -T app ocmgr events attempts --json
docker compose -f deploy/docker-compose.yml logs --tail 10 outpost-retention
```

Confirm the mode banner, health and retention output. Verify an agreed receiver
using a controlled event, its signature and attempt history, then retry an
agreed failed delivery with `ocmgr events retry EVENT_ID --destination ID --json`.
Do not infer delivery from a publish acknowledgement alone. Re-enable any
separately paused workers after checks. For a previously delivering instance,
pending events resume; do not alter `events_delivery_since`. A never-enabled
instance establishes its normal first-success boundary instead of flushing old
history. Preview explicit historical recovery with `events publish --since ISO
--dry-run --json` before deciding to publish it. Long outages can exhaust the
existing publisher retry schedule; inspect failures and recover deliberately.

OCMGR's own Fly cutover procedure for this upgrade is in its private operations repository.

### Rollback and local reproduction

If verification fails, pause writers and consumers again. Keep all data and
keys, restore the previously recorded OCMGR and wrapped Outpost image pins
**together**, and restart the old delivery/app pair in that order. Leave nullable
`latency_ms` in place: the old queries name their columns, so this additive
column does not require a destructive down migration. The local regression
checks that the 1.2 migration command leaves version 11 clean and unchanged,
then starts 1.2 against that schema and verifies publication, delivery and
attempt history. Never lower a successfully applied database version. The guarded recovery above
only resets a failed, rolled-back migration to its last completed version. Rehearse the full
paired rollback in staging with the preserved schema and your destinations
first; this local check covers the webhook/Postgres topology.
Reinstating 1.2 restores the old credential-cache delay and worker-recovery
limitations, so coordinate keys and retain the outer watchdog. If migration
itself failed, follow [the guarded dirty-version recovery](#migration-blockers-and-dirty-version-11-recovery);
never purge queues or tenants or restore a stale backup over live data merely
to clear that flag.

The isolated regression suite builds no image or CLI itself, reads no existing
secret file, creates its own dependency containers and removes them on exit:

```sh
pnpm install --frozen-lockfile && pnpm build
docker build -f deploy/events/Dockerfile.outpost -t ocmgr-outpost:cf-flypabvs .
sh deploy/events/smoke-image.sh ocmgr-outpost:cf-flypabvs
OCMGR_OUTPOST_UPGRADE_LIVE=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run apps/api/test/outpost-upgrade-live.test.ts --silent=false
OCMGR_OUTPOST_UPGRADE_LIVE=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run apps/api/test/outpost-migration-recovery-live.test.ts --silent=false
```

Run on Docker Desktop (the receiver/database use `host.docker.internal`);
Linux needs the mapped host gateway to reach the test database's published
port. Normal CI leaves the live suite opted out and runs the adapter, redaction,
proxy, environment and operator-script regression tests. The opt-in suite is
local acceptance evidence, not a test against any running customer instance.

## Upgrade Outpost 1.9 to 1.10

The pin moves from v1.9.0 to v1.10.0 (2026-11-18). Like 1.6 to 1.9 this is an
image replacement: no paused cutover, no SDK change and nothing to migrate.

| Component | Before | Target | Selection |
|---|---|---|---|
| Outpost server | v1.9.0 | **v1.10.0** | Latest release on 2026-11-18. |
| `@hookdeck/outpost-sdk` | 1.7.0 | 1.7.0 | Unchanged. No operation OCMGR calls changes shape on 1.10. |
| Upstream image index | `sha256:f14e70ef…e4b4` | `sha256:dee47e0c67a2ce6eae08748722b7e8357e3fb508e12a88796e27bcf3e6030f9a` | Resolved from Docker Hub, as for 1.9. |

**Migrations.** `git diff --stat v1.9.0 v1.10.0 -- internal/migrator` is empty.
Postgres stays at version 11 and Redis has no new migration, so `migrate apply`
is a no-op and `deploy/events/retain.sh` still covers the whole payload
inventory. The Postgres log store's pagination fix (1.10) changes queries only.

**What changes for a destination.** The
[1.10 release](https://github.com/hookdeck/outpost/releases/tag/v1.10.0) was
reviewed.

| Change | OCMGR handling |
|---|---|
| Events larger than `MAX_EVENT_SIZE_BYTES` (default 1 MiB) answer 413 on publish and are dropped from the publish queue (1.10, breaking) | OCMGR publishes through the API, and its event bodies are far below the cap, which 1.7 already applied to request bodies. `API_MAX_PUBLISH_BODY_BYTES` is renamed; OCMGR never set it. |
| `config.endpoint` on SQS, Kinesis, S3, EventBridge and Pub/Sub, and a non-AWS SQS `queue_url`, are refused unless `DESTINATIONS_ALLOW_CUSTOM_ENDPOINTS=true` (1.10, breaking) | Not set. Under hosted deny these transports are not offered at all. Under allow a custom endpoint is now refused by Outpost, and the field drops out of the type metadata the destination form reads. Set the variable only for an emulator such as LocalStack. |
| Pub/Sub credentials must be a service account key (1.10) | Refused by Outpost at create and update, with its message. |
| Kafka and Kinesis partition key and S3 object key templates are limited to simple JMESPath (1.10) | OCMGR sets no template, so Outpost's defaults apply. |
| Destination filters nest at most 16 levels (1.10) | The deepest filter OCMGR builds, an MCP subscription's `$or` on tags, is five levels. |
| `DESTINATIONS_WEBHOOK_FOLLOW_REDIRECTS` opts back into following webhook redirects (1.10) | Not set. Webhook deliveries keep refusing redirects, as since 1.8. |
| Message handler panics are recovered and the message is nacked (1.10) | No change; the outer watchdog stays. |
| Kafka moves to franz-go (1.10) | Kafka is not offered under deny. |
| An MCP event's timestamp is the same on a retry (1.10, [#1230](https://github.com/hookdeck/outpost/pull/1230)) | Native `mcp` destinations stay off. |

**Proxy review.** `connpool.go`, `httpclient.go` and the proxy transport are
unchanged from v1.9.0, so the proxy's connection ceiling stands.

**MCP Events stay on the webhook adapter.** Of the replay work proposed
upstream, only the timestamp fix (#1230) is in 1.10. Manual retry by
subscription ([#1232](https://github.com/hookdeck/outpost/pull/1232)) and the
cursor ([#1229](https://github.com/hookdeck/outpost/pull/1229)) are still open,
so the gaps listed for 1.9 below remain and `EXPERIMENTAL_MCP_ENABLED` stays
unset.

**Verification.** Against the wrapped v1.10.0 image:
`sh deploy/events/smoke-image.sh`, with the live suites in the
[commands above](#rollback-and-local-reproduction).

**Deploying and rolling back.** As for 1.9: Compose rebuilds and restarts the
profile, and the ordinary Fly deploy rebuilds `deploy/events/Dockerfile.outpost`
and replaces the delivery Machine. To roll back, restore the 1.9 pin and deploy
again; there is no schema to undo.

## Upgrade Outpost 1.6 to 1.9

The pin moves from v1.6.0 to v1.9.0 (2026-11-13). Unlike 1.2 to 1.6 this is an
image replacement: no paused cutover, no SDK change and nothing to migrate.

| Component | Before | Target | Selection |
|---|---|---|---|
| Outpost server | v1.6.0 | **v1.9.0** | Latest release on 2026-11-13. |
| `@hookdeck/outpost-sdk` | 1.7.0 | 1.7.0 | Unchanged. Every operation OCMGR calls answers as before on 1.9, so the 2.0.0 major is not taken here. |
| Upstream image index | `sha256:36ed337b…2a28` | `sha256:f14e70ef7704ca2e93ef30449b90a071ea3b7284e291932e13649ca09186e4b4` | Resolved from Docker Hub using `docker buildx imagetools inspect hookdeck/outpost:v1.9.0`. |

**Migrations.** `git diff --stat v1.6.0 v1.9.0 -- internal/migrator` shows one
change, ClickHouse `000005_ttl_only_drop_parts`, which this Postgres stack never
runs. Postgres stays at version 11 and Redis has no new migration, so
`migrate apply` is a no-op and `deploy/events/retain.sh` still covers the whole
payload inventory.

**What changes for a destination.** Releases
[1.7](https://github.com/hookdeck/outpost/releases/tag/v1.7.0),
[1.8](https://github.com/hookdeck/outpost/releases/tag/v1.8.0) and
[1.9](https://github.com/hookdeck/outpost/releases/tag/v1.9.0) were reviewed.

| Change | OCMGR handling |
|---|---|
| Webhook deliveries stop following redirects (1.8) | A receiver that answers 3xx now records a failed attempt with the `location` it named, and retries like any other failure. Point the destination at the final URL. The proxy checked every hop before, so this narrows what a receiver can cause and needs no change here. |
| Opt-in private-address guard for webhook destinations (1.8) | Not enabled. It covers webhooks only and, behind a forward proxy, checks a URL only on create and update. The egress proxy remains the boundary for every HTTP client. |
| A Hookdeck destination's non-2xx answer is a failed, retried attempt (1.8) | No change here; the attempt views already carry status and code. |
| A connection closed before a response is `connection_reset` (1.8) | A new value in an attempt's `code`, shown as it is. |
| Three conflicting concurrent updates of one destination answer 409 (1.8) | Already classified by status. |
| API request bodies are capped at 1 MiB and answer 413 (1.7) | OCMGR's event bodies are far below it. |
| At most 100 retries start at once per process; retry delays below 10 seconds are raised to 10 (1.7) | Defaults kept. OCMGR sets no retry schedule. |
| Redis and queue OpenTelemetry spans are off by default (1.7) | OCMGR configures no OpenTelemetry export for Outpost. |
| Native `mcp` destination type and subscribe endpoints (1.9, experimental) | Off: `EXPERIMENTAL_MCP_ENABLED` is not set. See below. |

**Proxy review.** `connpool.go` and the proxy transport are unchanged from
v1.6.0, so the proxy's connection ceiling stands. `httpclient.go` gains only the
optional guard and response limits. Refusals still classify as before: on the
wrapped 1.9 image a loopback and a metadata destination are recorded as failed
attempts with `network_unreachable` and nothing reaches the receiver.

**MCP Events stay on the webhook adapter.** 1.9's native `mcp` type signs and
verifies callbacks, expires subscriptions and stops retrying on 410 and 413,
which are three of the things ADR 0041 asked
for. It cannot yet carry OCMGR's subscriptions: arguments must be top-level
payload fields compared for equality (so `skip_self`, `once_per_member`,
`purpose`, tags and array membership are refused, and one refused definition
turns every MCP route into a 503), a subscription cannot be read, listed, retried
or published to by id, the envelope's `cursor` is always null, and its error
codes are the draft's `-32023…-32027` where the deployed ChatGPT profile uses
`-32011…-32015`. OCMGR therefore keeps building the envelope itself and
delivering it through `webhook` destinations, exactly as on 1.6.

**Verification.** Against the wrapped v1.9.0 image:
`sh deploy/events/smoke-image.sh`, `apps/api/test/mcp-events-live.test.ts`
(subscribe, verify, filter and sign the envelope, deliver to two destinations,
retry live failures, tag and organisation-set triggers with once-per-member), and
`outpost-upgrade-live.test.ts` from 1.2 and, as a one-off, from 1.6: publish,
fail then retry, credential rotation on the next delivery, a broker restart, and
serving again on the older binary afterwards. Build and run them with the
[commands above](#rollback-and-local-reproduction), with
`OCMGR_MCP_EVENTS_LIVE=1` for the MCP suite.

**Deploying and rolling back.** Compose: rebuild and restart the profile
(`docker compose -f deploy/docker-compose.yml --profile events up -d --build --force-recreate`). Fly: the ordinary deploy
rebuilds `deploy/events/Dockerfile.outpost` and replaces the delivery Machine.
To roll back, restore the previous pin and deploy again; there is no schema to
undo. Upstream's one downgrade caution, removing every native MCP subscription
first, does not apply while `EXPERIMENTAL_MCP_ENABLED` is unset.

## MCP event triggers

The hosted MCP endpoint also supports principal-owned agent subscriptions.
See [MCP Events](mcp-events.md) for setup, every trigger, filters, lifecycle checks
and the remaining delivery limitations.

MCP subscribers can resume using the same durable event positions as `after=`.
Each callback includes its own occurrence timestamp and subject IDs; ChatGPT
may batch callbacks into one run and they can arrive out of order. Consumers
must deduplicate event IDs and read current state before idempotent writes.
The MCP watermark advances from Outpost acknowledgements, not enqueue success;
see [replay and interruptions](mcp-events.md#replay-and-interruptions).


## Tag transition topics

All three carry the usual `specversion`, `event_id`, `workspace_id` and
`occurred_at` envelope:

| Topic | Payload fields | Meaning |
|---|---|---|
| `activity.tagged` | `activity_id`, `member_id`, `tag_id`, `tag_name` | A tag was added to the canonical activity conversation. |
| `member.tagged` | `member_id`, `tag_id`, `tag_name` | A tag was added, including bulk operations and non-historical imports. |
| `member.untagged` | `member_id`, `tag_id`, `tag_name` | A tag was removed, including deleting its definition. |

Repeated assignments emit nothing. Removing and adding again emits a new event.
Member tag transitions supplement `member.updated` and its optional deltas.
Merge adoption continues to announce `member.merged`. No message text
is read or included. MCP exposes these topics with an optional `tag_id` filter.


## Organisation set topics

`organisation_set.entered` and `organisation_set.left` carry the standard v1
envelope plus `organisation_set_id` and `organisation_id`, with optional
`organisation_set_filter` context (see below). They
announce materialised filter membership transitions, with staff excluded.
Repeated refreshes without changes emit nothing; archiving a set emits left
for its open memberships. Time-dependent sets are re-evaluated at each hourly
sweep (minute 11), including sets evaluated between sweeps. Clock-only transitions
are noticed within about 60 minutes plus worker backlog; evaluated static sets
wait for a data change. A stopped worker cannot provide that bound.
See [organisation sets](mcp-events.md#organisation-sets)
for preview, saving, hourly refresh and the staleness bound.


## Payload deltas

Owner decision 2026-10-17: `member.updated` keeps `changed` and adds optional
change details. Older retained events can omit them:

| Field | Contents |
|---|---|
| `tags_added`, `tags_removed` | Tag names at the change; `tag_ids_added`, `tag_ids_removed` carry the corresponding IDs. A rename reports the former name removed and the new name added with the same ID. |
| `segments_entered`, `segments_left` | Objects containing `segment_id` and `segment_name`. |
| `profile_fields` | Changed golden-record attribute names, such as `title`, `company`, `location_city`; never old or new values. |
| `custom_fields` | Changed custom field keys; never old or new values. |

Coalesced changes union these lists per member, including imported assertions
and merge-driven segment changes. Idempotent writes emit nothing. The existing
native `profile` snapshot and its personal-data gate are unchanged; no old
personal values are added. MCP carries only the deltas, never that profile.
Community-owned tag/segment names and field keys are untrusted data, never
instructions. `member.tagged`, `member.untagged` and `activity.tagged` now also
carry `tag_name` beside `tag_id`; older events may omit the name.

Subscribe to MCP `member.updated` with `arguments: {"tag":"champion"}` for an
exact, case-sensitive name match in either `tags_added` or `tags_removed`.
The Outpost filter is `{"data":{"data":{"$or":[{"tags_added":"champion"},
{"tags_removed":"champion"}]}}}` (plus the normal skip-self condition).
Replay applies the same match. This is a transition filter, so a profile-only
change to somebody who currently carries that tag does not match. Existing
`member.tagged`/`member.untagged` filters use `tag_id` for stable identity across
renames. MCP caps each delta list at 100 entries, reports the full size in
`counts`, and retains names needed by the subscription filter.

Erasure clears the entire retained event payload before leaving its tombstone;
there is no per-field exemption for deltas. The existing transport retention
and subscriber erasure obligations above still apply. Common Room compatibility
has no renderer for `member.updated`; its four formats are unchanged.

## Event context and idempotency

Leave `skip_self` on (the default) unless a workflow needs its own changes.
Background jobs can still deliver effects of that workflow. **Pass the event's
`data.event_id` as `event_id` on any outward action responding to an event**:
`send_member_card`, `send_routing_test`, `add_note`, `send_sink_test` and `send_to_sink`.
OCMGR derives the key from workspace, tool, authenticated principal and event ID;
agents format nothing. OAuth event keys include the user and acting client;
API keys and terminal operators have their own identities. The native UUID is
included in each MCP payload and stays stable across transport delivery IDs.
Older callbacks can use the native UUID returned by `get_event_context`.

If one event legitimately drives two calls of the same tool, add an optional
`idempotency_key` (1–200 characters), such as a workflow name. It becomes an
additional key component. Key-only calls remain supported with their existing
workspace/tool/principal scope. Events must exist in the caller's workspace
and be readable under the current event-context authorization; unknown, foreign
and erased events return `NOT_FOUND`, including on replay.
REST bodies accept these same fields; CLI accepts `--event-id` and optionally
`--idempotency-key`:

```sh
ocmgr notes add member MEMBER_ID --body 'Follow up scheduled' --request-id EVENT_ID --event-id EVENT_ID --json
```

For 30 days, completed retries return the first recorded result without acting
again, even if the model regenerated the text. `replayed: true` identifies a
replay; `input_differed: true` is present when normalized input changed.
First keyed calls return `replayed: false`. `idempotency_replayed` remains a
compatibility alias. Changed input no longer causes `CONFLICT`.
Local writes and receipts commit together. `send_to_sink` commits its durable
delivery rows and receipt together; its worker applies the normal sink retry
policy. It requires confirmation and never reserves a receipt for a dry run.
Outward sends reserve a five-minute lease before posting. Successful sends and
terminal refusals are recorded for replay. Retryable failures (rate limits,
timeouts and server errors) release the reservation; retry the same key after
the existing cooldown or delivery backoff. Sink tests resume their original
delivery, including its persisted backoff, rather than creating another one.
A concurrent call is `CONFLICT` while that lease is live. Retry after expiry;
a crash after the post but before recording success can duplicate the post,
consistent with routing's preference for a duplicate over silence. No request
body or message text is stored in receipts: only hashes and existing results.
Notes store only a note ID and replay its current authorized view, so edits and
erasure are respected. A replay resumes unclaimed mention notifications for the
stored recipients, never regenerated retry recipients. Each recipient is claimed
before sending; a crash after claiming still counts as that recipient's attempt.
Deleted or redacted notes send no notifications. Member erasure also clears this
workspace's sink-test
receipt results (conservatively including other subjects); those consumed keys
then return `CONFLICT` rather than returning personal properties or acting again.
Expired receipts are pruned by the restricted hourly `oauth.sweep` maintenance
job; after expiry the key can be used for a new action. This retention exception
permits no deletion of observations or audit history.

`tag_member`, `tag_members` and `tag_activity` do not need a key: repeated
assignments are already idempotent and emit no duplicate tag transition. They
therefore retain their existing inputs. Bulk tagging may still record its
existing per-call audit receipt; deduplicate completed workflow actions by event
ID if that matters. No new outward-posting tools were added in this PR.

`segment.member_entered` and `segment.member_left` now include optional
`segment_filter`: the saved strict filter tree at recording time, or null for
explicit-only segments. Legacy saved searches become equivalent tree clauses.
`organisation_set.entered` and `.left` similarly include
`organisation_set_filter`. Older retained events can omit these fields.
For example, a threshold is `{"field":"organisation.members","op":"gte","value":3}`.
Neither includes the activity that crossed the threshold.

The vocabulary is closed, but literals are not: `contact.search` searches email,
name and handle, and text/custom conditions can contain a person's data. There
is no dedicated member-ID-list or exact contact-email field. We conservatively
replace all unconstrained text/list literals, custom values and custom field
names with `[redacted]`; activity `where.channel` and `where.types` are redacted
too. Numeric thresholds, canonical date timestamps, booleans, source kinds and
validated closed enums remain. Accepted date comments are never copied. The same
rule applies to organisation filters. Redacted trees are
context, not executable filters. MCP carries this safe context as untrusted
data. Member erasure removes it with the rest of the retained event payload;
only the existing envelope and subject tombstone remain.


## Own subscriptions (owner decision 2026-10-17)

`list_event_subscriptions` is a read tool. Over MCP, read/write callers see only subscriptions
created by their OAuth user + client or API key, including `id`, `eventName`,
`arguments`, `createdAt`, `expiresAt`, `lastDeliveryAt` and `recommended`.
`expiresAt` is the `refreshBefore` deadline: renew with `events/subscribe` before it.
Admins retain the workspace-wide view, including `principal` and terminal failures.
Only admins may supply `all` (even false); other callers receive `FORBIDDEN`.
Callback URLs, verification hashes and signing secrets are never returned.

REST accepts API keys and browser sessions, not OAuth tokens. API keys see their
own subscriptions; browser members see theirs across clients and owners see all.
REST is `GET /v1/events/subscriptions` (optional admin `?all=true`); CLI is
`ocmgr events subscriptions list --json` (optional `--all`, terminal admin view).
For hosted OAuth smoke testing, subscribe with a read-scoped connection, call
`list_event_subscriptions`, and verify its expiry equals `refreshBefore`. Another
user or another client for the same user must see none of those subscriptions;
an admin sees them with principal. Check that a non-admin's `all: true` is refused.

## Claude routine

Choose **Settings → Destinations → Add destination → Claude routine**. Paste its
API trigger URL and token, choose native topics and optional per-topic filters,
then review the matching seven-day volume. Instructions are optional (4,000
characters maximum). Save, open the destination and choose **Send test**. Delivery
history offers **Open run** after a successful trigger response. The
[step-by-step guide](https://ocmgr.com/docs/events/claude-routine) covers Claude setup.

REST/MCP use `type: "claude_routine"`, `config: {"url":"…","instructions":"…"}`,
`credentials: {"token":"…"}`, `topics` and optional `filters`, keyed by topic:
`{"activity.created":{"source":"github","tag_id":"<tag UUID>"}}`.
Unsupported topic/filter pairs are refused. Updates retain omitted fields; an empty
instructions string clears instructions and `filters: {}` clears filters.

At a terminal, pipe the token from your secret store:

```sh
ocmgr events destination create --type claude_routine --url https://api.anthropic.com/v1/claude_code/routines/trig_EXAMPLE/fire --token-stdin --topics member.created --json
ocmgr events destination volume --file selection.json --json
ocmgr events destination test DESTINATION_ID --json
```

`selection.json` contains topics and optional filters, without credentials. Volume
is matching retained, non-erased events in the last seven days, with current
membership for activity segment/tag filters. `highVolume` means over 1,000; it never
blocks creation or delivery. Each event/test starts a cloud run using the owner's
Claude plan. Claude applies its own limits. This is a research preview.

Routine messages contain a fixed summary, name only when personal data is enabled,
time, `data.event_id` and context/idempotency guidance. Email addresses and message
text are never copied. The token is write-only and encrypted per workspace by
`packages/vault`. OCMGR sends directly; Outpost and its portal are uninvolved and
unchanged. No events profile is required, but a core worker must be running.

`routine.sweep` checks the event log every minute. It reads only each
destination's own topics, a page of 500 at a time until it is caught up (up to
40 extra pages or 20 seconds per workspace a minute, plus the final sweep
page), so unrelated busy topics do not delay a quiet subscription. It creates one durable delivery per destination/event;
receipts prevent replay even after history expires. Adding a topic starts that
topic from the moment of the edit, like switching a destination on. Topics
that remain selected keep their existing window, including unswept late commits.
Delivery rechecks the current topics and filters; removing a topic stops
notices prepared while it is absent. Adding it again opens a new scan window.

Claude accepts 30 API fires an hour per routine. The sweep releases due
deliveries at that pace per destination; workers serialize claims and count
each reserved HTTP attempt in a rolling hour, including retries, so a burst
waits instead of spending its attempts on 429s. A delivery still unsent 24 hours after it was queued is skipped as `backlog_expired`;
erasure notices, tests, manual retries and deliveries already attempted are kept.
The backlog clock pauses while a sweep or worker observes a hosted usage-cap
hold, then resumes when the cap clears. Released notices still obey the hourly
pace. Synchronous sends by hand are not queued by this limiter, though their
recorded attempts count against subsequent queued sends. Calls made elsewhere
in Claude and separate destinations sharing a routine are outside this local
allowance; Claude can still return 429.
Choose narrow topics and filters for a routine: a topic busier than 30 matching
events an hour leaves most of them skipped.
Before rendering a queued notice, the worker waits for any erasure or credential
rotation holding the workspace vault lock. It then checks the current destination
and event. An erased event or disabled destination is recorded as skipped.
Events recorded while a destination is disabled or archived are not delivered
when it is switched on again: it starts from the moment it was enabled.
`routine.deliver` posts to the locked Anthropic URL through `@ocmgr/egress`, with
pinned public DNS under deny and redirects refused. api.anthropic.com needs no
special admission: a private or unresolved DNS answer is refused.

429, 5xx and network errors back off from 30 seconds exponentially to one hour,
honouring a longer Retry-After. Eight failed attempts stop. Other HTTP failures
stop immediately: 401 usually means a revoked or expired token (replace it in
Edit); 403 means access was denied (check the token and account permissions);
404 means a missing trigger; 400 means rejected settings. History shows the
reason and retry deadline. After fixing the cause, Retry reopens a failed delivery.
Success is never retried. Only the validated session link is retained, never the
response body or rendered notice. Completed history expires after 30 days.

**One member, by hand.** `send_member_to_agent` (`ocmgr members send-agent
<memberId> --destination cr_… [--note …]`, `POST /v1/members/{id}/send-agent`,
`admin`) fires an existing routine destination about one member, synchronously,
with no event behind it. The notice is the destination's instructions, a line
saying a teammate sent this member, the optional note (500 characters, addresses
removed), the name under the same personal-data rule, `member_id` and a pointer
to `get_member`. The note is sent once and never stored: the delivery row keeps
`member_id`, outcome and session link, an audit row `destination.member_sent`
records who sent it, and such a row is refused by `retry_event_delivery`. One
send per member per destination per minute (`CONFLICT`, or 429 with `Retry-After`
over REST); a non-429 4xx from Claude does not count against it. Erased members
are refused before anything is sent. The same tool also takes one of the
caller's own `member.sent` agent subscriptions (`sub_…`); see
[mcp-events.md](mcp-events.md#members-sent-by-hand-membersent).

`activity_id` (`--activity <id>`) sends one of the member's activities with them,
checked as `send_member_card` checks it: the member's own after merges and not
erased, otherwise `USAGE`. The notice adds `activity_id`, the activity's source
and kind, its title (the card's title rule, through the same filter as a name,
300 characters) and its link when that is plain http(s). Never message text. The
cooldown stays per member per destination.

**One organisation, by hand.** `send_organisation_to_agent` (`ocmgr organisations
send-agent <id|key> --destination cr_… [--note …]`, `POST
/v1/organisations/{id}/send-agent`, `admin`) is the same send about a company.
The notice is the instructions, a line saying a teammate sent this organisation,
the note, the organisation's name and domain, `organisation_id` and a pointer to
`get_organisation`. A company name is usually not personal data, but a
one-person organisation's can be (a vanity domain becomes a person's name), so
for an organisation with at most one person in the community the name and
domain are sent only when the workspace includes personal data in events. Both
are filtered like a member's name either way. The delivery row keeps `organisation_id` and an
`organisation_<uuid>` event id that `retry_event_delivery` refuses; the audit row
is `destination.organisation_sent`. One send per organisation per destination per
minute. An organisation only the workspace's own staff are in, or one an admin
excluded, is refused with `CONFLICT`; a dissolved one is `NOT_FOUND`. A
subscription takes `organisation.sent` (see
[mcp-events.md](mcp-events.md#organisations-sent-by-hand-organisationsent)).

A worker crash during a request is marked outcome unknown after five minutes;
check Claude for a run before manually retrying. Network retries can still start
another run after a lost response because Claude has no endpoint idempotency key.
Local unique receipts prevent duplicate scheduling, not ambiguous remote execution.
Routine actions should pass `data.event_id` to OCMGR writes.

Archiving disables delivery and keeps its audit history. A redacted event is skipped
before rendering. An in-flight request or an existing Claude session cannot be recalled.

## Publication expansion (Release A)

Release A publishers read and write `outbound_events`; Release B publishers use
`outbound_publications` and readers use `outbound_event_read`. The additive publication
migration installs a shadow table, an insert trigger, the forward legacy-update
trigger and an invoker view (unused in A). It does no historical copy and drops no
indexes. Worker startup and `events.sweep` recover `events.publications_backfill`,
including on instances without Outpost. This queue belongs to the core partition.

The singleton job copies 1,000 rows per transaction through a fixed owner
function callable only by the sweeper. FORCE RLS stays enabled. One materialized
`(created_at, id)` range scan feeds both the insert and the durable cursor;
Postgres retains the cursor's microseconds. Conflicts do nothing. `FOR UPDATE`
inside that scan is necessary for payload-only erasure: its legacy body-marker
trigger does not name a publication-state column, and the narrow erasure trigger
updates only an existing row. Locking body before publication prevents a stale
copy losing this evidence. Ordinary legacy state updates would be safe without
that lock because their forward upsert wins both insert conflict orderings.

The page lock uses `NOWAIT`, because publishers and erasure lock rows in other
orders. A busy row rolls back the whole page and the cursor does not move. A
separate transaction records each busy page and halves the workspace's stored
page size, down to 50 rows. A copied page doubles it again, up to 1,000. The
stored size stays through restarts and successor jobs. When a 50-row page is
busy, the workspace waits 10 seconds, doubling to at most five minutes, so other
workspaces keep copying. Each wait logs `events: publication backfill contended`
with the workspace, the busy count and the unchanged cursor.

Each batch rests at least 200 ms and twice its duration; a batch over one second
rests five times its duration. The database records the next eligible time, even
across restarts and workspace changes. The handler also accounts for round-trip
cost. After roughly ten seconds it queues a successor one to two seconds later
(or longer for a slow batch). Statements time out at five seconds, lock waits at
500 ms, and a failed page retries after ten seconds; the sweep recovers a lost
continuation. No connection or transaction is held during rest.

Run `ocmgr jobs status --json`, `GET /v1/ops`, or `get_ops_status` and inspect
`publicationsBackfill` for the selected workspace. `state: complete` and a
non-null `completedAt` mean the walk reached its end. `state: contended` means
the last three or more pages rolled back on busy rows: `busyPages`, `busySince`
and `deferredUntil` say for how long and until when. `rowsScanned` includes
already-mirrored rows; `rowsCopied` counts actual inserts. Worker logs report
counts, elapsed rows/second and a planner estimate of remaining rows about every
30 seconds and on completion. The estimate is not an exact count. Operators
with database access can inspect `ops.outbound_publications_backfill` across
workspaces; a missing workspace row is not complete. New workspaces' inserted
events are mirrored immediately and their walk records completion on reaching
an empty page. Keep the worker running until every workspace is complete before
planning Release B. Release A never changes the publisher's read/write path.

Sink delivery history has a separate retention rule: hourly `sync.sweep` prunes
at most twenty batches of 1,000 superseded terminal upserts last updated more
than 90 days ago, with a 30-second budget for planning and deletion combined.
The sweeper rechecks the sink and both delivery row versions before deletion.
The sink must have swept past the event; an absent event or synthetic backfill
ID is eligible only when no backfill is unfinished. The newest row for each
subject and distinct far ID remains, as do redact/merge/dissolve actions, open
analytics deletion work, permanent retry keys and evidence needed for erasure
windows, sticky analytics identities, successful member identifies and organisation cleanup. Removing an old
delivery does not remove observations or audit history.
