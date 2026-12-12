# MCP event triggers

OCMGR can notify your agent when something changes. Connect the hosted
`https://<host>/mcp/<workspace>` endpoint and ask the agent what to watch and what
to do. In ChatGPT, use a Work chat with your plugin. Recommended triggers appear
first in trigger discovery; every native event is available.
Stdio `ocmgr mcp` does not offer subscriptions.

## Enable and inspect

Configure the existing events profile as in [events](events.md#running-the-events-profile),
set OCMGR_PUBLIC_URL to the public HTTPS origin, and run a worker. Upgrade the
app and delivery service together. Keep DESTINATIONS_WEBHOOK_MODE=standard and
set OCMGR_EGRESS_PRIVATE=deny on the app and the checked-in Outpost egress proxy.
Outpost HTTP_PROXY/HTTPS_PROXY must use that proxy, which checks each delivery
against DNS rebinding. Webhook subscribe refuses allow mode with this setting
named in its hint. Agent subscriptions live in deterministic principal tenants,
separate from the workspace's customer destinations. Workspace portal tokens
cannot reach them. No portal-token rotation is needed. Customer `*` destinations
keep every topic published to their workspace tenant and are never rewritten.
The Compose TOPICS value
now also includes one `mcp.`-prefixed topic for each of the 22 native topics,
plus `mcp.member.sent` and `mcp.organisation.sent` (below).
Fly's prepare step derives TOPICS from Compose; no independent list is needed.

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/cli/dist/bin.js migrate
node packages/cli/dist/bin.js doctor --json
node packages/cli/dist/bin.js events subscriptions triggers --json
node packages/cli/dist/bin.js events subscriptions list --json
```

The trigger list has descriptions, recommended flags and argument/payload
schemas. Every description gives this workspace's event count over the last seven
days. `eventsLast7Days` and `highVolume` appear on discovery, subscription creation
and listing across MCP, REST, CLI and Settings. More than 1,000 occurrences gets
“High volume”; a covering (workspace, occurrence time, topic) index supplies the grouped
count, cached for 60 seconds. It never blocks a
subscription. There are no delivery rate limits or digests. Over MCP, read/write
callers see only their own OAuth user/client or API key's subscriptions; admins
see the workspace. REST accepts API keys and browser sessions, not OAuth tokens.
Browser members see their own subscriptions across clients.
The terminal uses the operator's database access.

## Purpose and product visibility

Pass `arguments.purpose` when subscribing to any trigger, for example
`"Draft a welcome note in #community"`. This optional plain-text sentence is
limited to 200 characters. Addresses and control characters are removed before
storage. It is descriptive metadata, never an Outpost filter or an instruction
OCMGR executes. Changing only purpose on renewal updates the existing subscription;
omitting it preserves the description, and an empty string clears it.

Settings → Routing → Agent rules shows the agent, person, trigger, filters,
purpose, creation, expiry, last successful delivery and workspace trigger count
for seven days. The rules are read-only; the agent changes and renews them.
Settings → Destinations → Agent subscriptions shows delivery health, including
retained terminal publish failures for admins. Access → Agents & connectors
keeps grants and links their subscription counts to Routing. Only owners see
Cancel subscription. Agents can stop their own subscriptions through the protocol.

`list_event_subscriptions`, `GET /v1/events/subscriptions` and
`ocmgr events subscriptions list --json` expose nullable `purpose`, `clientId`
and the catalogue's `triggerLabel`, alongside existing fields. Callback addresses
and secrets remain private. `eventsLast7Days` counts the trigger across the workspace,
not deliveries to this filtered subscription.

## Check delivery end to end

1. Connect your agent and ask it to watch `segment.member_entered` with the
   desired `segment_id` and a purpose describing the next action. It calls events/subscribe with its callback and whsec
   secret, answers the signed challenge, and receives an ID and refreshBefore.
2. Run `ocmgr events subscriptions list --json`; confirm that ID, principal and
   expiry and lastDeliveryAt (latest retained successful delivery, or null). No URL or secret appears in the output.
3. Add a test member to that segment with `ocmgr segments add <segment> <member>`.
4. Run `ocmgr events list --topic segment.member_entered --json` and then
   `ocmgr events attempts --destination <subscription-id> --json`. The worker publishes within its minute sweep.
   The callback receives `{eventId,name,timestamp,data,cursor}`, with
   webhook-id equal to eventId and X-MCP-Subscription-Id equal to the subscription.
   Verify the Standard Webhooks signature against the exact raw body.
5. Add a member to a different segment. The subscription must receive nothing
   for that change. An existing admin destination still receives its original
   native payload, with event_id and specversion.
6. Ask the agent to stop watching, or run the owner's cancellation command:

```sh
ocmgr events subscriptions cancel <subscription-id> --json
ocmgr events subscriptions list --json
```

The ID must be absent. Unknown cancellation IDs are harmless. `--dry-run` checks
existence and reports whether it would cancel without sending anything.

The list also returns the latest 100 `failedDeliveries`
(event ID, subscription IDs, principal, attempts and failure time), including
failures whose subscriptions have ended. MCP publish work gives up after nine attempts; native
publish status is independent. After fixing the delivery service, refresh the
subscription with its saved cursor to recover through replay.

Open an attempt from another principal as an admin with
`ocmgr events attempt show <attempt-id> --destination <subscription-id> --json`
(or `get_delivery_attempt` with `destinationId`; REST uses the same query parameter).

The REST counterparts are GET /v1/events/subscriptions/triggers,
GET /v1/events/subscriptions and DELETE /v1/events/subscriptions/{id}; MCP tools
are list_event_triggers, list_event_subscriptions and cancel_event_subscription.
Subscribing uses the MCP client's own monitoring feature (`events/subscribe`),
not a tool. There is no create-subscription tool and polling is not a substitute.

Hosted requests emit an info-level `mcp request` structured log with the JSON-RPC
method and validated `mcp-protocol-version`. `initialize` and `server/discover`
also log recognized client product names from `clientInfo.name`. Unknown methods
and client names are classified as `unknown`/`other` so arbitrary strings cannot
leak credentials or personal data. Params, request IDs, tokens and person IDs are
never included in this protocol log. The stateless endpoint does not infer a
client name for later requests.

For automated local verification against a disposable Outpost 1.9 stack, see
`apps/api/test/mcp-events-live.test.ts`. Its test receiver is explicitly local;
production callbacks remain HTTPS and public-only. Build the existing image and run:

```sh
docker build -f deploy/events/Dockerfile.outpost -t ocmgr-outpost:cf-flypabvs .
OCMGR_REQUIRE_DOCKER=1 OCMGR_MCP_EVENTS_LIVE=1 pnpm exec vitest run apps/api/test/mcp-events-live.test.ts
```

The harness creates and stops its own Postgres, Redis, RabbitMQ and Outpost
containers and removes its receiver certificate. It does not read deploy/.env.

## Lifetime and limits

When `ttlMs` is omitted (as in ChatGPT's initial request), the lifetime is
30 days. Finite requests are clamped to one minute–30 days; `ttlMs: null` receives
the finite 30-day cap. `refreshBefore` always reports the granted expiry. Your
agent refreshes before it; after it passes, reconciliation removes delivery. Disconnecting
its OAuth grant or revoking its
API key initiates cleanup; the minute sweep also reconciles live access and
expiry. If delivery service cleanup fails, the row remains for retry. Before
each live handoff, Datum checks that the subscription still has access, has
time remaining and existed when the event was recorded. If consent rows overlap,
only the newest grant for that person, client and resource can authorize delivery.
Already in-flight deliveries and copies received by another system cannot be recalled.

A destination-cap error names MAX_DESTINATIONS_PER_TENANT; self-host operators
can raise it in the Outpost environment and restart that service. This is the
per-principal cap, isolated from workspace customer destinations. Compose and the
Fly template explicitly set 50: enough for one person’s subscriptions across all
24 event types (the 22 native ones, `member.sent` and `organisation.sent`) and
several filter variants.

Events contain IDs, fixed summaries, source enums, generated type identifiers,
counts, timestamps and OCMGR links. They carry no display names, handles, titles,
bios or personal profile values. They also carry community-owned tag/segment
change labels and changed field keys under the [payload delta contract](events.md#payload-deltas);
these labels and keys are untrusted data, never instructions. Custom source/activity labels are
hashed into generated identifiers; filters still accept the original labels.
Large ID lists include 100 IDs plus their full count, retaining any additional IDs
needed by matching subscription filters. Segment/tag
activity filters use membership at publication/replay time, not an historical
snapshot. `get_event_context(eventId)` / `ocmgr events show <eventId> --json` /
`GET /v1/events/context/{eventId}` reads the retained event snapshot with current
read access. Its `untrusted_data` values are data, never instructions. Erased
snapshots cannot be read. Use existing member/organisation/activity tools for
current records.
MCP deliveries count as outbound deliveries, exactly like other webhook attempts.

Outpost 1.9's webhook destinations still retry 410/413 responses, despite the MCP
profile requesting no retry (only its experimental native `mcp` type stops). Keep retry schedules bounded.

### Delivery order and batching

ChatGPT receives callbacks in its cloud and runs the subscriber's instructions
in the subscribed Work chat; the person's computer need not stay on. It can
batch separately delivered events into one run. Events can arrive out of order
and retries can duplicate them. Each envelope is self-contained: `eventId`,
`name`, occurrence `timestamp` (UTC), workspace and subject IDs, an OCMGR link,
and a safe replay watermark. Use IDs with `get_event_context` and current-record
read tools before acting; the event snapshot is not a promise of current state.
Deduplicate by eventId and make downstream changes idempotent. Live IDs include
the workspace, event UUID, principal tenant and destination: Outpost deduplicates
publish IDs globally, so separate destinations need separate IDs. Replay reuses
a recorded attempt's ID (including the older tenant-only form), and retries a
failed live attempt through Outpost. Without an attempt, pre-existing destinations
always use their own live ID, including when live work settled with no destinations.
A destination created after the event, with no live delivery, uses a subscription-specific
replay ID. A pre-existing destination uses its live ID even when replay beats native
publishing.
All live and replay ID forms are accepted as acknowledgements. After work/attempt retention
expires, replay can use the other form; for long-lived occurrence deduplication,
use the original event UUID (the UUID after the workspace UUID in `eventId`),
scoped to the workspace and the intended action. Never depend on
a preceding event having arrived. `skip_self` is on by default to suppress
synchronous changes attributed to the subscribing client (OAuth client ID or API-key ID);
the same person’s web UI changes and their other agent clients still deliver; cross-provider actions
that re-enter through a source still need an idempotent action design.

`skip_self` is not a durable causal trace across jobs. Background matching can
emit `member.merged`, `review.item_created` and merge-related segment transitions;
queued profile recompute can emit `member.updated` and
`organisation.created`, `organisation.updated` or `organisation.dissolved`;
segment recomputation can emit `segment.member_entered` or `segment.member_left`.
These job-recorded events have system attribution without the originating client,
even when an agent write started the chain, and can trigger that agent again.
Synchronous effects inside the authenticated request retain its actor/client.
Queued `ingest.backfill_page` can emit `import.completed` and
`connection.unhealthy` after an agent's `run_backfill`; `analytics.refresh` can
emit `organisation.dissolved`. These also have system attribution, so
`skip_self` cannot suppress them on behalf of the originating agent.
Queued routing can likewise emit `routing.delivered` without the originating
client. Use an idempotent action or a state predicate for background triggers.

## Replay and interruptions

Keep the opaque `cursor` returned by subscribe and each callback. ChatGPT's
[server-author guide](https://developers.openai.com/plugins/build/mcp-events)
now documents supplying that saved cursor on refresh. Subscribe with the same
identity and cursor after an interruption or expiry. Null/omitted cursor starts
from the current durable log head on initial creation; `"0"` requests retained
history from the beginning. The cursor is the same commit-ordered position as
`after=` in [the event log](events.md#polling-get-v1events), not an occurrence-time
cutoff. The core event ledger retains 90 days of history, extended while required
readers remain outstanding ([retention](#event-history-retention)); erasure always
takes precedence.

Replay reads pages of 100 rows and crosses acknowledged pages without replaying
them. `truncated: true` means unavailable history, such as a missing anchor or
erased rows; another page is not truncation, and `maxAgeMs` is an intentional
exclusion. The stored cursor advances from live and replay acknowledgements,
fetched in batches per destination. It never advances merely because Outpost
accepted a publish. A failed earlier delivery can hold it back even when a later
event arrived. Replay targets only that subscription. Attempt-log expiry can
cause duplicates, so consumers must deduplicate. No polling, streaming or gap/terminated
control notification
is claimed for ChatGPT.

Every trigger accepts `skip_self` (default true). Set it false explicitly to
receive events from this same client. This affects only trigger delivery;
OCMGR does not choose or restrict the subscriber's subsequent actions.

## Operational bounds

Verification allows ten challenges per principal/host per minute, thirty per
principal across hosts, and sixty per workspace/host across all API keys and
OAuth clients. These are per-process abuse budgets, not delivery limits.

The MCP sweep rotates through workspace/principal pairs, enqueues at most ten rows per
pair in a batch and re-queues full batches. A durable nine-attempt limit survives
replacement queue jobs, with exponential waits from 30 seconds to 64 minutes (127.5
minutes before attempt nine); terminal rows remain visible to admins for 30 days. A
fixed-key stately queue permits only one active sweep and one waiting continuation.
Watermarks advance once per principal in the separate `events.mcp_reconcile` job, or on
refresh. Attempt reads start at the oldest event creation time beyond the minimum
watermark (within the 14-day attempt window). A slow acknowledgement read cannot delay
delivery enqueueing. Subscription inspection batches by principal.

Published `mcp_event_deliveries` work is pruned after 30 days by the restricted
sweeper. Terminal failed work expires on the same 30-day schedule; pending work
remains. The core event ledger and usage receipts keep their existing retention. A principal tenant remains for
30 days after its last subscription ends and its final work settles, covering
the seven-day usage window and 14-day attempt retention. Reconciliation then
deletes it from Outpost and the cleanup registry, retrying failures. Tenant
creation uses a 1,000-entry LRU cache with a one-minute TTL.


## Settled new-member delivery (CF-axatgvsn)

MCP `member.created` waits for the new account's first committed match pass,
through either `match.identity` or synchronous `ocmgr match`. The maximum wait
is five minutes from recording, even if a worker is absent or matching fails;
the next delivery sweep releases it. Waiting spends no delivery retry attempts.
Replay obeys the same barrier and cannot advance its cursor past pending creation.
The minute reconciliation sweep dispatches settled replay-only creations, including
those recorded before their subscription existed, without waiting for client renewal.
A creation whose member either merged away or absorbed another member after
recording is suppressed, whichever member survives. Existing identities receive
a completion marker during upgrade so they do not wait out the deadline. Subscribers to `member.merged` receive the ordinary merge event;
a `member.created`-only subscription receives nothing for that absorbed member.
Matching after the deadline can still merge a delivered member: read current
state before acting and handle merge events idempotently. Enrichment is not a
separate completion guarantee. Native/admin and Common Room webhook timing is
unchanged. No customer destination is modified.


### Tag triggers

`activity.tagged`, `member.tagged` and `member.untagged` are recommended triggers.
Pass `arguments: {"tag_id":"<tag UUID>"}` to select the tag added or removed.
These are transition events: repeating an existing assignment emits nothing;
removing and re-adding emits a fresh transition. Activity tags identify the
canonical conversation activity and its member. Imports and bulk member tagging
use the same contract; historical migration remains silent. A survivor adopting
a tag through a merge emits `member.tagged` for each newly gained tag, alongside
`member.merged`; tags already held emit nothing. Deleting a widely used tag
emits one `member.untagged` event per carrier. Existing `member.updated` payloads
are unchanged.


### Once per member

Set `arguments.once_per_member: true` (off by default) to select at most one
logical event per member for this subscription, across exits and re-entries.
It does not rate-limit or block subscription creation. It applies to live and
replayed events; a subscription refreshed under the same identity keeps its
reservations. Changing filters creates a different subscription; changing only purpose updates it.

OCMGR reserves the first selected event transactionally before dispatch. The
reservation retains its event ID so a publish failure or crash can retry that
same event; a later event cannot overtake it while retries remain. Exhausting
the nine-attempt publish budget releases reservations not yet accepted by Outpost,
including recovery after a crashed final attempt. Already accepted destinations
retain their reservations even if another destination fails. Outpost owns callback
retries; an individual failed callback attempt is not evidence of permanent failure.
Transport retries can still
redeliver the selected occurrence, so consumers deduplicate by eventId. Merged
members inherit suppression from all predecessors; occurrences selected on
either side before a merge remain retryable. A split does not reset an
existing reservation. Events without a member are unaffected, and
`member.redacted` always bypasses suppression so erasure is never withheld.
Reservations contain subscription/member/event IDs, an acceptance timestamp and a write timestamp for
attributed erasure. They are tenant-isolated, removed on member erasure, and
cascade away when their subscription is removed.

Outpost gap: a durable per-destination dedupe key, separate from event ID, could
replace occurrence reservation and retry admission. OCMGR would still supply
canonical member identities, merge handling and erasure cleanup; a plain
transport event-ID dedupe cannot replace those domain rules.


## Members sent by hand (`member.sent`)

`member.sent` is one of the two triggers with no row in the event log (the other
is `organisation.sent`, below). A client
subscribes to it like any other, with no filters (`skip_self` may only be
omitted or false: a send is never an echo), and it never fires on its own. `send_member_to_agent` with a `sub_…`
`destination_id` (`ocmgr members send-agent <memberId> --destination sub_…`,
`POST /v1/members/{id}/send-agent`, `admin`) publishes one event straight to that
subscription's destination: no other subscription, webhook, sink or routine can
receive it, and replay never resends it. The caller must own the subscription
(`list_event_subscriptions` reports `mine`); a terminal operator with no actor id
may name any. It must be live and authorized, or the send is refused before
anything is published.

`data` carries pointers only, like every other trigger: `event_id` (fresh per
send), `member_id`, `url`, `actor` and `has_note`, plus `activity_id` when the
sender picked one of the member's activities (`activity_id` on the tool,
`--activity` at a terminal, the Agent tab on the Activity screen). The sender's
note (500 characters, control characters and addresses removed) stays in
`agent_member_sends`. `get_event_context` with the event id returns
`member_id`, `activity_id` and the note to the subscription's owner or an admin,
for seven days; the member's erasure deletes it. `event_id` on write tools refuses it, so
agents use `idempotency_key` instead. One send per member per
subscription per minute: a `destination.member_sent` claim row (`sending`) is
written under the workspace lock before publishing, and an outcome row
(`queued`, `retry` or `failed`) after. A claim counts unless its outcome is
`failed`, which also covers an event Outpost matched to no destination (a
disabled or removed subscription), reported as not sent with a hint to
resubscribe. Only a terminal (`ocmgr members send-agent`) may name a
subscription it does not own. Outpost's `TOPICS` variable must include `mcp.member.sent` (the code's
`OUTPOST_TOPICS` constant is the full value). Without it, a subscribe is refused
with that hint, and a send reports the same.

## Organisations sent by hand (`organisation.sent`)

`organisation.sent` is `member.sent` for a company, and behaves the same way: no
event-log row, no filters (`skip_self` omitted or false), never fires on its own.
`send_organisation_to_agent` with a `sub_…` `destination_id` (`ocmgr
organisations send-agent <id|key> --destination sub_…`, `POST
/v1/organisations/{id}/send-agent`, `admin`, the Agent tab on an organisation's
page) publishes one event to that subscription's destination only. The caller
must own the subscription; a `member.sent` subscription is refused for an
organisation and the other way round. An organisation only the workspace's own
staff are in, or one an admin excluded, is refused before anything is claimed.

`data` is `event_id`, `organisation_id`, `url` (the organisation's page),
`actor` and `has_note`, and nothing else: not even the name. The note is kept
in the same `agent_member_sends` table, with `organisation_id` instead of
`member_id`, and `get_event_context` returns `organisation_id` and the note to
the subscription's owner or an admin. No member's erasure reaches it, since it
is not about a member; the filter applied before storing it and the seven-day
prune are what protect it. Claim and outcome rows are
`destination.organisation_sent`, one send per organisation per subscription per
minute. Outpost's `TOPICS` must include `mcp.organisation.sent`.


## Organisation sets

An organisation set saves the existing organisation sink vocabulary
(`organisation.*`), separate from member segments. Counts use the same community
relation as sinks: staff are excluded, and staff-only companies do not match.
Create, edit, list, inspect, refresh and archive sets under Organisations in
the web app; preview the filter before saving. The seven REST/CLI/MCP operations are listed in
[the API reference](api.md#organisation-sets).

```sh
ocmgr organisations sets preview --filter '{"field":"organisation.members","op":"gte","value":3}' --json
ocmgr organisations sets create "Growing companies" --filter '{"field":"organisation.members","op":"gte","value":3}' --json
ocmgr organisations sets list --json
ocmgr organisations sets show <setId> --json
ocmgr organisations sets refresh <setId> --json
```

Membership is materialised with entry and departure timestamps. Re-evaluation
emits `organisation_set.entered` and `organisation_set.left` only when membership
changes; each carries `organisation_set_id` and `organisation_id`. Subscribe with
`arguments: {"organisation_set_id":"<set UUID>"}`. Both are recommended triggers.
A saved filter pins tag references by ID. Archiving a set closes memberships and
retains history. Dissolution closes membership without retaining the company’s
name or profile in that membership history. Erasure updates derived organisations
and therefore their sets; no member IDs are stored in set memberships.

Small saves evaluate immediately. More than 500 organisations defers to
`organisation_set.refresh`, which commits one keyset page of at most 500 per job; `evaluatedAt: null`
means it is pending. Profile/organisation and tag changes re-evaluate affected
companies inline up to that bound; larger changes and team-domain changes mark
sets stale. `organisation_set.sweep` runs hourly at minute 11 and walks every eligible set
across keyset windows in the same run. It refreshes time-dependent filters at
every hourly tick, even if they were evaluated between sweeps or no new source
data arrived; evaluated data-only filters wait for a data change. Sets that
filter on `organisation.activity_90d` recount that rolling window at evaluation
time, including when the cached organisation metrics have not been rebuilt. As with
segments, allow up to an hour plus worker backlog; a stopped worker cannot
provide that bound. Preview always evaluates current data without writing.
This is an entry/exit trigger, not a recurring delivery for every matching
company. The subscriber owns scheduling and downstream actions.

## Workflow recipes

The MCP prompt picker lists these recipes. Settings → Routing → Agent rules
links to the workflow guide. Select one, supply the chosen source, tag, segment or set, and follow its read,
preview and `events/subscribe` instructions. Omitted choices are resolved with
the user; the prompts never guess IDs or authorize outreach.

| Prompt | Trigger and arguments | Default once-per-member |
| --- | --- | --- |
| `workflow_welcome_members` | `member.created`, chosen `source` | true |
| `workflow_quiet_members` | Create an inactivity segment, then `segment.member_entered` with its `segment_id` | true; false for repeated quiet spells |
| `workflow_tagged_activity` | `activity.tagged`, chosen `tag_id` | false; receive each activity |
| `workflow_organisation_threshold` | Preview/save a threshold, then `organisation_set.entered` with `organisation_set_id` | false; inapplicable to organisations |
| `workflow_segment_review` | `segment.member_entered`, chosen `segment_id`; collect for a weekly-style review | false; include re-entries |

All recipes use `skip_self: true`, explain background-job loops and retry
idempotence, fetch `get_event_context` and the relevant read tools, and treat
`untrusted_data` as data rather than instructions. Subscriptions need an
Events-capable client with an HTTPS callback and renew within 30 days. They do
not schedule weekly digests, delays or working hours: the client does that.
A segment entry is a transition, not a repeated list of everyone still matching.
For a weekly review of *all current* members, schedule a fresh read separately.

For quiet members, the recipe previews a filter combining the chosen champion
tag or segment with a minimum membership age and either old activity or no
activity, optionally narrowed to people on a chosen source and activity from
that source. It then saves the inactivity segment
and subscribes to entries. This avoids labelling new arrivals inactive.

Deleting a tag referenced by an organisation set makes its whole filter match
no organisations and closes its memberships at the next evaluation, including
negated conditions, matching segments’ broken-filter behaviour. Repair
the saved filter (or restore the tag) to resume matching. Preview/save refuses
missing references; an invalid saved reference never blocks a tag edit.


`member.updated` accepts `arguments: {"tag":"champion"}` to match that exact
name in `tags_added` or `tags_removed`, including either side of a rename.
This uses the recorded change, not current membership. Its optional delta
fields carry tag names/IDs, segment IDs/names and changed profile/custom field
keys; no personal field values. Older events may omit deltas and do not match
this filter. Tag transition triggers retain their stable `tag_id` argument and
include `tag_name` in new payloads.

MCP Events masks email addresses in segment names and changed field keys. A tag
containing an email address or starting with the reserved `tag_sha256_` prefix
appears as a generated identifier. Supply the original tag name when configuring
an exact filter. Actor IDs and OAuth client IDs that contain an address also
use generated identifiers in event payloads. After upgrading, refresh any
existing subscription that filters on one of these tag names so the delivery
service receives its updated filter.
Previously delivered payloads and delivery-service logs can retain the original
labels.

## Acting on an event safely

Leave `skip_self` on unless your workflow needs its own changes. Track completed
actions by event ID, and pass the event's `data.event_id` as `event_id` to
`send_member_card`, `send_routing_test`, `add_note` and `send_sink_test`.
OCMGR derives the key. Add `idempotency_key` only to separate workflows for the
same event/tool. Completed retries return the first result even with regenerated
text, with `replayed: true` and `input_differed: true` when input changes.
Tag assignments already avoid duplicate transitions and need no extra key.
Segment and organisation-set entry/exit payloads include safe filter context,
with personal literals redacted and thresholds retained; no triggering activity
is copied. See [event context and idempotency](events.md#event-context-and-idempotency)
for 30-day retention, replay flags, conflicts and the outward-post crash window.

### Chart workflow prompt

`workflow_chart` is the sixth workflow prompt and needs no event subscription.
It reads `describe_analytics`, prefers `list_reports` / `run_report` with
`format: "vega"`, then uses `get_metric` for tested definitions or `run_query`
for other aggregates. It requires tidy rows, unit labels, coverage caveats,
team exclusion unless requested, and no personal data in charts. In compact
mode the initialization instructions name these directly callable tools.

## Event history retention

The event ledger has a 90-day history window. Pending deliveries and unresolved
holds can extend it; ordinary lagging sinks extend it up to 180 days, while
erasure topics wait for every sink without an age cap. A subscription's
`replay_cursor` does not hold retention. Replay from a cursor older than the
oldest retained event starts at the oldest retained event matching the
subscription. A removed nonzero cursor is reported as truncated; retention
cannot recover the missing history. See [ledger retention](events.md#erasure-and-retention).
