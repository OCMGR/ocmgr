# Routing to Slack

Routing is the retention hook. Everything else in OCMGR is something you
go and look at; routing is the part that comes to you, and it is what makes a
community manager open the tool on a Tuesday rather than at the end of a
quarter.

The message is why. Anybody can put a webhook on a repository and get
"octocat opened an issue". What a routing rule posts is:

> **Ada Lovelace** opened an issue: [Crash on startup](#)
> Lattice · first seen 12 Jun 2024
> Also [slack:ada](#) · `github:ada-l`
> github · acme/widgets · 8 Sep at 09:30 · [Ada Lovelace in OCMGR](#)

which is the identity graph doing the one thing the person reading the channel
cannot do for themselves.

## Set one up

```sh
# 1. A Slack app that can post. `chat:write` and `im:write` are both in the
#    manifest; if your app predates one, add the scope and reinstall.
ocmgr connection setup slack                       # prints the human steps
ocmgr connection verify <connectionId> --json | jq '.details | {chatWrite, imWrite}'
# → both true. `chatWrite: false` means no rule can post at all; `imWrite: false`
#   means a rule can post to a channel but not to a person. The message says
#   what to do about either.

# 2. Which channel. `chat:write` lets the bot post in channels it is *in*, so
#    either invite it (`/invite @ocmgr`) or set `joinChannels`.
ocmgr connection update <connectionId> --config '{"joinChannels":true}'

# 3. Which channel, or which person, by id — the picker in Settings reads the
#    same call. A `user` needs no invitation: `im:write` opens the conversation.
ocmgr connection discover <connectionId> --json \
  | jq -r '.targets[] | select(.selectable) | "\(.kind)  \(.id)  \(.name)  \(.note // "")"'

# 4. The rule. It is created live; pass --disabled to save one first.
ocmgr routing rule create "New issues → #support" \
  --source github --event-types issue_opened \
  --filter '{"repo_names":["acme/widgets"],"first_time_contributor":true}' \
  --connection <connectionId> --channel C0123456 --channel-name support

# …or to a person, by Slack id or by an address the graph already knows.
ocmgr routing rule create "Champions → me" \
  --source github --connection <connectionId> --user U0123456 --user-name ada
ocmgr routing rule create "Champions → me" \
  --source github --connection <connectionId> --user-email ada@example.com

# 5. Prove the destination is reachable, then watch what happens.
ocmgr routing test "New issues → #support"   # one per rule per minute
ocmgr routing test --user U0123456 --connection <connectionId>   # no rule needed
ocmgr routing rule list --json | jq '.rules[] | {name, deliveries, lastFailure}'
ocmgr routing deliveries --status skipped --json
```

The same seven capabilities are `/v1/routing-rules`, `/v1/routing-deliveries`,
`/v1/connections/{id}/discover` over REST and
`list/create/update/delete_routing_rule`, `list_routing_deliveries`,
`send_routing_test`, `list_discovered_targets` over MCP. A rule is named by its
name (case-insensitively) or its id everywhere, `list_routing_deliveries`'
`rule_id` included (CF-iztvgpxl). The four writes need **admin**, not `write`: a
routing rule is the only thing in OCMGR that makes it post somewhere other
people can see.

`routing test` is limited to **one message per rule per minute**, and — in its
`--user` form, which has no rule — to one per person per minute. It is the only
capability here that posts on demand, with nothing to ingest and nothing to
match, so it is the only one an agent in a retry loop turns into thirty
messages. The limit is on the *destination*, because what is being protected is
somebody's channel or somebody's inbox and two callers with two keys are two
callers posting into one room; it is spent whether or not the message got out,
since the ask is the thing that reaches Slack. Over HTTP it is a 429 with
`Retry-After`; at a terminal it is `CONFLICT` and exit 6.

The `--user` form answers the question somebody has *before* they write a rule:
can this instance reach me in Slack at all? Over REST it is
`POST /v1/routing-tests` with `{connection_id, user_id}` — the same tool, at a
second address, because it is one capability rather than two.

## The rule

```jsonc
{
  "name": "New issues → #support",
  "source": "github",              // which source's activity to watch
  "event_types": ["issue_opened"], // empty means every type the source reports
  "filter": {
    "repo_names": ["acme/widgets"],   // github
    "channel_ids": ["C0123", "#support"], // slack, by id or by name
    "category_ids": ["7", "How-to"],      // discourse, by id or by name
    "tags": ["champion"],                 // the community's own labels
    "not_team": true,                     // ← on unless you turn it off
    "first_time_contributor": false
  },
  "destination_connection_id": "…",  // a `slack` connection, not `slack-export`
  "destination_channel_id": "C0123456",  // …or `destination_user_id: "U0123456"`
  "enabled": true
}
```

For a `G…` destination, Slack uses the same ID prefix for legacy private
channels and group direct messages. Before posting or editing a card, Datum
asks Slack for the conversation type. A legacy private channel works when the
bot belongs to it and can read its metadata (`groups:read`). The default
manifest omits that scope. If Slack cannot confirm the room, the card is
skipped. Group direct messages are unsupported.

**A destination is a channel or a person, never both.** They are stored as a
discriminated union (`destination.kind`) rather than as "a channel id that might
begin with a D", because the two are refused for different reasons — a channel
needs `chat:write`, a person needs `im:write` as well — and because a DM has no
channel id at all until `conversations.open` has been called. That call is made
at delivery time, inside the same attempt as the post, and its answer is written
down per (connection, person) in `dm_channels`: Slack hands out the same `D…`
for ever, so asking twice is a round trip spent to learn something already
known. Moving a rule from one arm to the other clears the other's columns,
including that cached conversation.

**A rule direct-messages your team. It never direct-messages the community.**

A card in `#community` goes to a room your colleagues chose to be in. A direct
message is a notification on somebody's phone, about themselves, from an app
they never installed — so the two are not the same permission, and the second
one is only ever pointed at your own staff. Outreach is a non-goal ("What is not built"), and
a rule that DMs every new contributor is the shortest path to making this an
outreach tool.

"Team" is the same definition every headline count uses: a **verified** email on
one of your `team_domains`, or the reserved **`team` tag**. Creating, applying,
removing or editing this tag through REST/MCP requires admin scope; imports skip
it and report why. The tag is the
escape hatch and it is meant to be used — the founder on gmail, the contractor
who has not linked an address, the person who joined Slack this morning:

```sh
ocmgr workspace settings set --team-domains acme.io   # everybody with a verified @acme.io
ocmgr tags add <memberId> team                        # anybody else
```

`--team-domains` replaces the list and needs at least one domain: a bare flag
(often an unset shell variable) is refused rather than taken as "clear it".
`ocmgr workspace settings set --clear-team-domains` empties the list on purpose.

The restriction is enforced in four places, because a team is a live fact rather
than a list checked once:

| When | What happens |
|---|---|
| `rule create --user` / `--user-email` | refused, `CONFIG` and exit 2 — including with `--disabled`, since a disabled rule is one toggle from delivering |
| `rule update --user` | refused; the rule is left exactly as it was |
| a delivery, every time | `skipped` with the reason on the row, so somebody who leaves the team stops receiving cards on the next event rather than whenever the rule is next edited |
| `routing test --user` | refused before the cooldown is spent or anything is written down |

`--user-email` resolves **team members only**. An address belonging to somebody
in your community comes back the same way an unknown one does — "no one on your
team has that address" — because a flag that turns any member's address into a
Slack id is a people-search whatever it was added for.

`destination_user_name` is a **snapshot**, kept for display, and it goes stale
when somebody changes their Slack handle. That is deliberate: the alternative is
a `users.info` on every render of the rules list, to correct a label on a rule
whose actual destination — the `U…` — never moved. Re-picking the person in
Settings refreshes it, and the id is what is delivered to either way.

The picker in Settings → Routing lists the same set, which is why it is short:
`connection discover` drops people a rule could not be pointed at and reports
how many under `details.usersWithheld`. On a workspace with eighteen thousand
members that is the difference between a dropdown of your five colleagues and a
dropdown of the community.

Clauses are **ANDed**; each list is an **OR**. Adding a repository narrows the
rule, it never broadens it — that is the shape every filter UI has, and the
alternative is the one nobody predicts.

**A rule only routes what happened after it was written.** This is not a filter
clause and it cannot be turned off. Routing is switched on against a community
that already has years of history, and the first ingest after a rule exists is
routinely tens of thousands of events — every matching one of which would be a
Slack message, in somebody else's workspace, with no undo. So `evaluateActivity`
compares `activity_events.occurred_at` against the rule's `created_at` and
ignores anything older. The old activity is still ingested, still matched and
still on the member's timeline; it is only not announced.

The anchor is *creation*, not enabling: a rule saved disabled in March and
switched on in September will not announce the summer. That is the conservative
direction on purpose, and making a second rule costs one command.

Two defaults are the interesting ones:

- **`not_team` is on.** Routing is about what the *community* is doing. A
  channel that also relays your own colleagues talking to each other is one
  people mute within a week, and a muted channel is a retention feature that
  has stopped working.
- **`first_time_contributor` asks about the person, not the account.** Somebody
  whose second Slack account we have just matched has been here a year; a rule
  that announced them as new would be the identity graph publishing its own
  duplicate.

A filter key the schema does not recognise is **refused** rather than stored.
`channel_id` (singular) is the plausible typo, and a rule that quietly matched
nothing for a fortnight would be worse than an error at the call that made it.

### What a rule routes, and from when

A rule announces what **happens** while it exists, and the test is on the
event's `occurred_at` — the source's clock — rather than on when we heard about
it. So a webhook delayed by an outage, an ingest nobody ran for a week and a
queue that was down all afternoon all route when they finally land: those events
happened after their rule.

An event must postdate **two** anchors:

- **the rule's creation**, not its enabling. A rule saved disabled in March and
  switched on in September announces nothing from the summer. Without this, the
  first ingest after a rule is written is tens of thousands of historical events
  and there is no undo — the messages are in somebody else's workspace by the
  time anybody notices.
- **the connection's creation**. The same flood by the other door: a rule
  written last month, a GitHub org connected today, and the slice of its back
  catalogue that happens to postdate the rule announced in one burst. Nothing
  that happened before we were connected to a source is news.

`ROUTING_ANCHOR_GRACE_SECONDS` (five minutes) is the fuzz on both comparisons,
because one side of each is somebody else's clock: two minutes of disagreement
would otherwise silently eat the first minutes of a new rule, which are the
minutes somebody is watching the channel to see whether it worked.

Old activity is still ingested, still matched and still on the member's
timeline. It is only not announced.

### Segment rules: when people move (ADR 0036)

A rule may watch a **segment** instead of a source. It has no `source`; its
`event_types` are `segment.entered`, `segment.left` or both, and its filter
names the segment:

```sh
ocmgr routing rule create "Champions → #community" --segment <segment> \
  --connection <slackConnectionId> --channel C0123456 --disabled --json
# → "source" absent, "eventTypes": ["segment.entered", "segment.left"],
#   "segment": {"id": …, "name": "Champions"}
ocmgr routing rule list --json      # the rule shows the segment it watches
```

- **What is posted** is the member card — the same builder as every card,
  so the same things are never on it: no message text, no address — with the
  segment named and whether the person entered or left.
- **Where it comes from** is the event log: `route.segment_sweep` runs every
  minute on the worker, reads `segment.member_entered` and
  `segment.member_left` from the last twenty-four hours for each workspace
  with a live segment rule, and writes one delivery per (rule, event) — unique
  on `(rule_id, event_id)`, so a sweep that runs twice posts once. The two
  anchors above apply as they do to activity: a movement from before the rule
  existed is not announced.
- **`not_team` and `tags` apply**, so your own staff entering a segment is not
  news unless you say it is.
- **A DM destination must be team**, exactly as for any rule. The segment
  page's **Notify me** creates such a rule for the person pressing it: their
  own address goes as `destination_user_email` (`--user-email` on the CLI),
  and the server resolves it to a *team member's* Slack account or refuses.
- A rule with both a `source` and a segment, or neither, is refused
  (`USAGE`).

## What the card shows, and what it never shows

Titles and metadata. Never message text (ADR 0007) — the connectors discard
message bodies at ingest, and the card builder is handed named fields rather
than the payload, so a row stored under the `store_message_text` opt-in that
ADR 0038 retired does not change what a card can carry. No email addresses either: the subject is
assembled attribute by attribute rather than through `getMember`'s `profile`
field group, because "we only put some of what we fetched on the card" is a
weaker guarantee than not fetching it.

The title is the activity's own, and a thread root that has none takes its
**thread fact's** title (hand-off 27): a Slack-authored post that Tightknit
titles is a Slack message Slack never titled, and its card now reads like the
site post beside it. Only the thread's root takes it — the message whose `ts`
names the thread — never a reply. The fact must exist when the card is
rendered; one first read by a later poll titles later cards, not cards already
posted. A fact whose author was erased has no title to give.

Every Slack `mrkdwn` text object sets `verbatim: true` to keep names and
URLs from automatic interpretation. Explicit links retain their formatting.
Everything interpolated goes through `escapeMrkdwn` — `&` first, or `<` becomes
`&amp;lt;`. An issue titled `<https://evil.example|Click here to reset your
password>` renders as that text rather than as a link, and one titled
`<!channel>` notifies nobody. A `ref` whose scheme is not `http(s)` is dropped
and the label stays as plain text.

## The pipeline

```
ocmgr ingest    →  activity rows the page actually inserted
                        (runBackfill's `onActivityEvents`, after the commit)
                     →  route.evaluate(ws, activity_id)
                          → one `deliveries` row per matching rule
                            (unique on (rule_id, activity_id))
                        →  route.deliver(ws, delivery_id)
                          → chat.postMessage, unfurl_links:false
```

The first arrow is the one to know about. Until the pipeline itself moves onto
the queue, the thing that ingests is a CLI process rather than a worker, so
`ocmgr ingest` takes an **enqueue-only** pg-boss handle and sends one
`route.evaluate` per newly inserted row. It is inert on a workspace with no live
rule — a fresh install pays nothing, not even a connection — and a queue it
cannot reach produces a warning and an ingest that still succeeds, because
losing a page of ingested activity to a Slack misconfiguration would be the
worse trade. `unroutedActivityIds` in the engine lists what was never offered to
the evaluator, for a repair script; it has no command of its own yet.

| queue | dedupe | retry | policy |
|---|---|---|---|
| `route.evaluate` | activity id (`singletonKey`) | 3 | `short`, 8 concurrent |
| `route.deliver` | `deliveries` unique `(rule, activity)` | 6, ~1 m → 1 h, jittered | standard, 4 concurrent; 1 msg/s/channel |
| `route.relabel` | member id | 2 | `short`, 2 concurrent |

`route.evaluate` is `policy: 'short'` **and** carries a `singletonKey`. Both are
needed: on a `standard` queue a `singletonKey` with no `singletonSeconds` is
silently a no-op.

`route.deliver` and `route.relabel` are *system* jobs even though their payloads
name a workspace. `defineJob` holds one tenant transaction for the handler's
whole run, and the middle step of a delivery is a call to Slack — that
transaction would sit on a pooled connection under a 30-second statement
timeout for as long as Slack felt like taking. They open a transaction per step
instead, so the boundary is the same one, crossed three times.

## Exactly-once, and the window that is left

The unique constraint on `(rule_id, activity_id)` is the mechanism, not a
convention. The same webhook delivered three times, a backfill re-reading a
page, and two workers racing all converge on one row and one post. The test that
proves it replays one event three times and asserts one delivery and one call.

**What is left is a window.** `deliver` runs three steps:

1. *claim* — read the delivery, stop if it is already `sent`, if the rule has
   since been switched off or archived, or if another worker has it; otherwise
   bump `attempts`;
2. *post* — outside any transaction, paced per channel;
3. *record* — `sent` with the message's `ts`, or the failure with its reason.

Two of those three stops in step 1 are worth naming. The **rule is re-read**:
somebody who switches a rule off means "stop posting", and a delivery that was
already queued must not arrive afterwards — it is recorded `skipped`, saying so.
And the claim is a **compare-and-swap that takes a lease**, not a plain
`UPDATE`: pg-boss can hand one delivery to two handlers (most easily when a job
outlives `expireInSeconds` and is retried while the first is still in flight),
and the unique constraint stops a second *delivery* row while doing nothing at
all about a second *message*. Requiring the row still to be on the attempt count
we read settles two workers who read it in the same instant — and that alone
was not enough. The wider case is a second job arriving while the first worker
is three seconds into a Slack call: the row still says `pending` and its count
is consistent, so the newcomer claims the next attempt and posts the same card
again. Two `boss.work` loops and a 400 ms post reproduced that on the first run.
So the claim also writes `leased_until`, held for `DELIVERY_LEASE_SECONDS` (120,
the same as `route.deliver`'s `expireInSeconds`, so the moment pg-boss gives the
job to somebody else is the moment the lease frees it) and released on every
path out of the post — a `Retry-After` included, since a lease still standing a
minute later would refuse the very claim the re-send arranged.

Between 2 returning and 3 committing, the message exists in Slack and the row
does not say so. A process killed in that gap re-posts on its retry.

That window is deliberate, and the alternative is worse. Marking the row `sent`
*before* posting turns a crash into a message nobody ever receives — a silent
loss — where this turns it into a duplicate somebody can see and delete. A
duplicate is a smaller harm than a silence.

**Measuring it.** The window is the round trip to `chat.postMessage` plus one
`UPDATE`. On a healthy instance:

```sh
# The p50 and p99 gap between a delivery being claimed and being recorded.
ocmgr routing deliveries --status sent --limit 200 --json \
  | jq '[.deliveries[] | (( .updatedAt | fromdate) - (.createdAt | fromdate))] | sort | {p50: .[100], p99: .[198]}'
```

On the instances this was written against that is 300–900 ms — the Slack call
dominates, and the `UPDATE` is sub-millisecond. A duplicate therefore needs the
process to die inside a sub-second window that opens a few times an hour on a
busy workspace. `ocmgr routing deliveries --status sent` is also where you
look if somebody reports one: two Slack messages with one `deliveries` row and
one `slack_ts` means the crash happened in the window; two rows means two rules
matched, which is a rule overlap, not a bug.

Graceful shutdown narrows it for free: `worker.stop()` lets a delivery in flight
finish rather than being retried after a post it already made.

### Routing history across a Slack connection change

A sent card records the posting connection, Slack conversation ID and message
timestamp. Relabels use all three, including after a rule moves. A card in a
previous destination uses the built-in headline after a move. A queued card
keeps its original address. Moving the rule to another Slack connection skips
ordinary pending cards. Cards explicitly held for reconnect follow the move
with the rule’s complete new address, including its channel or person.

When upgrading from a version before migration 0281, let the old routing workers
finish in-flight jobs and stop them, including any `serve --embedded-worker`
process. Install the new version on the API and workers, let startup migrations
finish, then resume routing. An older worker can still write a timestamp, but
only a new worker records which connection actually posted. Existing receipts,
channels and timestamps remain available. A pending card with no recorded
connection is skipped when offered for delivery.

To find sent cards whose Slack workspace needs independent confirmation, run
the following in the affected OCMGR workspace. For an erasure review, add
`--member MEMBER_ID` or `--activity ACTIVITY_ID` to narrow the results.

```sh
ocmgr routing deliveries --status sent --limit 200 --json |
  jq '{unconfirmed: [.deliveries[] | select(.postedConnectionId == null) |
        {id, ruleId, channelId, slackTs, postedAt}], nextCursor}'
```

Continue with `--cursor` until `nextCursor` is absent or null. Automatic edits
skip these receipts. To correct or remove a legacy card, have the Slack
administrator confirm the original workspace and the bot-authored message at
that conversation and timestamp using retained Slack-side records. Verify the
correction or removal in Slack and record the outcome in the request. If the
workspace cannot be confirmed, keep the item open for reconciliation.

## When it does not work

`deliveries.status` is the first thing to read. A lost `chat:write` holds
matching cards as `pending`, with the reconnect reason, and marks routing as
paused. This hold is routing-specific: the Slack connection stays active and
ingest keeps running. Re-grant the scope, or replace the token and run
`ocmgr connection verify <connectionId> --json`. Confirmed restoration releases
cards under 24 hours old; older cards are skipped with `held_too_long` and the
hours waited. A missing `im:write` remains a per-rule skip, so channel rules
keep posting. A skip is **not** a Slack failure — it means the rule cannot post as
configured, and retrying will not help:

| Code | What it means | What to do |
|---|---|---|
| `missing_scope` | a DM cannot open without `im:write`, or a channel join lacks its scope; lost `chat:write` holds instead | grant the scope, reinstall or replace the stored token, then verify the connection |
| `not_in_channel` | the bot is not in the channel | `/invite @ocmgr`, or set `joinChannels` on the connection |
| `channel_not_found` | wrong id, or a private channel | check the id; private channels are never requested |
| `is_archived` | the channel is archived | point the rule elsewhere |
| `cannot_dm_bot` | the rule names a bot, not a person | point it at a person, or at a channel |
| `user_not_found` | the `U…` is not in this workspace | `ocmgr connection discover` lists the ids that are |
| `account_inactive` | the person is deactivated | point the rule at somebody who is still there |
| `channel_is_a_person` | the rule's *channel* is a person or a direct message (`U…`, `W…`, `D…` or an `@handle`), which would reach their DMs without the team check a person destination gets | point the rule at the person instead (`ocmgr routing rule update <rule> --user U…`), which only reaches your own team; or at a channel |
| `no bot token is stored on connection …` | the connection has no stored token, and the worker has no usable `SLACK_BOT_TOKEN` — a served process ignores it unless `OCMGR_ENV_CREDENTIALS=1` | store the token on the connection (`ocmgr connection update <id> --secret-file <file>`); the message says which of the two applies |

A card whose Slack connection is **disconnected or waiting to be
reauthorised** is neither skipped nor retried: it stays `pending`, no attempt
spent, with "The Slack connection needs reconnecting (Settings → Sources);
this card posts when it is reconnected." as its error, shown here and on the
rule. Reconnecting releases it: a card from the last day posts on the next
minute's sweep; an older one is `skipped`, saying how many hours it waited,
so a reconnect does not flood a channel with stale cards. Edits to posted
cards wait for the next merge after the reconnect. **Pausing** the connection
does not stop a rule: pause is about reading sources, and a rule has its own
switch (`ocmgr routing rule update <rule> --disable`).

**A card nothing is going to post is picked up again** (CF-pcmfauvc). A
delivery is offered to `route.deliver` once, when it is made, so a crash or a
failed queue send between the two, or a poster that failed for a reason other
than the connection's grant (a vault key that will not decrypt, the database
gone for the whole retry window), used to leave it `pending` for ever. The
segment sweep calls enqueue inside the callback that creates its cards, but
pg-boss sends use a separate connection: enqueue is **not transactional**. A
rollback leaves no delivery row; an orphan job finds no row and completes as a
no-op. A worker can also fetch before the row commits. The recovery sweep is
the guarantee for a committed row with no job: every minute, per workspace,
it re-offers up to 100 `pending` cards that are not
leased, not held for a reconnect, have attempts left and have not changed for
75 minutes (longer than any retry is waiting). Each is offered once per such
window. A card made more than a day ago is `skipped` instead ("nothing
delivered it within a day"), one whose rule was switched off or archived is
`skipped`, and a direct message to somebody no longer on your team is `skipped`
before it is offered, by the same team rule every DM goes through. Cleanup
counts toward the same 100-card limit: recent recovery uses the indexed creation
age range, and stale cleanup examines only the remaining budget of rows from
an indexed, resumable cursor. Terminal history also spends that scan budget,
so a large historical backlog is cleaned over successive sweeps. Cards about erased members (including
a member merged into one) are skipped silently and never re-offered.

**Upgrading past the 2026-10-04 bug sweep:** a rule saved before it with a
person's id in `--channel` used to post into that person's direct messages,
team or not. Its cards are now `skipped` with `channel_is_a_person`, and nothing
else says so: after upgrading, run `ocmgr routing deliveries --status skipped
--json` and move any such rule onto the person, or a channel.

Everything else — 5xx, a reset connection, a rate limit — is retried six times
over about an hour and then dead-letters. `Retry-After` is honoured by
re-enqueueing with `startAfter` rather than by throwing, so a wait Slack asked
for does not consume one of the six attempts; `deliveries.attempts` is what
bounds that loop.

A rule that has never fired at all is usually one of four things, in this
order: `not_team` is on and the actor is on a team domain; **every matching
event predates the rule**, which is the backfill guard above and shows as an
empty deliveries list beside a busy activity feed (`ocmgr activity --json |
jq -r '.events[0].occurredAt'` against `routing rule show <rule> | jq
.createdAt`); the event type is named and the source calls it something else
(`ocmgr activity --json | jq -r '.events[].type' | sort -u` is the list); or
no worker is running (`curl 'localhost:3000/healthz?deep=1'`).

## Running the worker

```sh
ocmgr serve --embedded-worker      # one container, the self-host default
ocmgr worker                       # scale-out: same image, no HTTP
```

`serve` without the flag opens no pg-boss connection until something needs one:
it holds a **lazy enqueue-only** handle for `route.relabel` (a merge accepted
over REST or MCP changes who a posted card is about), and on an instance that
has never routed anything the handle is never built, because the read that finds
the cards worth editing comes back empty first. `ocmgr ingest` holds the
same shape of handle for `route.evaluate`. An enqueue-only handle creates the
queues it sends to and deliberately does not *update* them: reconciling queue
settings stays the worker's, and exactly one process should be doing it. Run
exactly one process with the worker on.

```sh
ocmgr jobs status                  # queue, connections, what routing posted
ocmgr jobs ls --dead               # what died, and on which queue
ocmgr jobs retry --queue route.deliver
ocmgr jobs purge --dead            # "I have read these"; the rows stay
```

`jobs status` is `get_ops_status` and `GET /v1/ops` at a terminal. The reads
open no pg-boss handle at all — asking whether a worker has ever run here must
not be the thing that makes the answer yes — so they work, and say `installed:
false`, on a database no worker has touched.

Give the container time to stop. `deploy/docker-compose.yml` sets
`stop_grace_period: 45s`, because compose's default of ten seconds can SIGKILL a
worker in the middle of the exactly-once window above, which is the one way a
deploy can produce a duplicate card.

`/healthz?deep=1` answers `503 {"status":"queue_stuck"}` when either five-minute
partition canary is more than 15 minutes old, the oldest runnable job is more
than 30 minutes old, or more than 20 jobs have been active over an hour.
`system.canary` proves core consumption; `piece.canary` proves pieces consumption.
Missing completions alone do not fail health, preserving startup grace and
installs without pieces. Admission is stricter: backfills need a fresh completed
canary for their destination partition. Both embedded and separate workers use
pg-boss rows for fleet health; `canaryAgeSeconds` remains the core age. See
[partition liveness](hosting.md#partition-liveness) for startup behavior and
commands to inspect each canary.

## Editing a card after a merge

`deliveries.slack_ts` is kept so a posted message can be edited. When the graph
later learns that `ada-l` is Ada Lovelace of Lattice, `route.relabel(ws,
member)` re-renders every card already posted about that person and edits it in
place — otherwise the product's own stale answer stays on display in the
customer's channel, which is the "unfixable bad merge" complaint inverted.

An edit is a courtesy: a failure is logged and swallowed, and a merge never
fails because Slack was busy.

Every path that changes who somebody is sends one: `review decide`,
`merge undo` and `merge split` at a terminal, and `resolve_review_item`,
`unmerge_link` and `split_identity` over MCP and REST. Each holds the same
enqueue-only handle `ocmgr ingest` does — `serve` keeps one for the
instance, `ocmgr mcp` one for its workspace, a one-shot command opens one
only if it has something to send.

Two bounds, because "edit every card about this person" is otherwise unbounded
work with a network call in it:

- **Thirty days** (`RELABEL_WINDOW_DAYS`), in the job and in the query that
  decides whether to enqueue one. A card from March re-sorts nothing and
  notifies nobody.
- **The database is asked before the queue is.** `membersWithRecentCards` is one
  indexed read answering "which of these forty people has a card worth
  editing", so a `match --all` that merges ten thousand people enqueues the two
  jobs with something to do — and a workspace that has never routed anything
  never opens a pg-boss connection to find that out.

`match` itself does not send them: an automatic merge run is the one path that
can change tens of thousands of people at once, and it belongs with the rest of
the pipeline moving onto the queue (CF-xbifbkiv). A card posted before such a
run keeps the name it was posted with until somebody touches that person.

## Sending one person's card, by hand

Routing is rule-driven, and one thing is not: **Send to Slack** on the member
page posts *this* person's card into a channel, or as a direct message to a
colleague, because somebody decided it was worth attention. No rule matched and
nothing happened; a person asked.

```sh
ocmgr members send-card <memberId> --connection <id> --channel C0123456
ocmgr members send-card <memberId> --connection <id> --user U0123456 \
  --note "worth a reply"
```

`POST /v1/members/{id}/send-card` and the `send_member_card` tool are the same
capability. All three are **`admin`**, like every other path that makes
OCMGR post where other people can see.

Five things it shares with the rest of this page, and one it does not:

- **It is the real card**, from the real builder, out of the graph — headlined
  by whatever that person last did, or by `join` when they have done nothing
  yet. Nothing is invented and no address is on it (ADR 0007).
- **It says who sent it.** A card that arrives because a rule fired needs no
  attribution; the channel knows what the rules are. One that arrives out of
  nowhere gets a `Sent by …` line, with the sender's optional `--note` above it.
  Both are escaped like every other interpolated value.
- **A person destination must be team.** `assertDmDestinationIsTeam` again, at
  the same call every DM in this repository goes through. There is no ad-hoc
  path around the outreach restriction, which is the point of it.
- **One card per person per minute.** The same compare-and-swap as the rule test
  and the ad-hoc DM, one table over (`card_sends`), claimed before anything
  reaches Slack so a caller that is refused has cost the channel nothing. What
  it protects is different from the other two: a channel, from thirty cards
  about the same person sent by an agent retrying a `sent: false`. And it is
  only spent on a card somebody can see *and* on a failure somebody can fix: a
  connection with no token, a `not_in_channel` or a `missing_scope`, a DM
  refused for not being team — none of those put a card anywhere, and each
  names something to go and do, so the minute goes back and the retry that
  fixes the cause is not made to wait for it. A `ratelimited` or a timeout
  names nothing to fix, so it **keeps** the minute: it is the only backoff this
  path has, and handing it back turns a loop reading `sent: false` into an
  unbounded stream of `chat.postMessage`. Once Slack has taken the card the
  minute is spent, whatever fails after.
- **It reports `sent: false` with a reason** rather than throwing, because every
  failure here is one somebody can fix — except "you may not message this
  person", which is an error on every surface.

The one thing it does not share: **it writes no `deliveries` row.** That table
is unique on `(rule_id, activity_id)` and is the record of what *routing* did;
an ad-hoc send belongs to no rule, and giving it a fake one would either break
the constraint that makes routing exactly-once or invent a rule nobody created.
The record is an `audit_events` row — `routing.card_sent`, with the member, the
connection, the conversation and Slack's `ts` — written *after* the send, so the
trail never claims a message that was never delivered.

## Sending one organisation's card, by hand

**Send to…** on an organisation's page does the same for a company:

```sh
ocmgr organisations send-card domain:acme.io --connection <id> --channel C0123456
ocmgr organisations send-card <organisationId> --connection <id> --user U0123456 \
  --note "renewal next month"
```

`POST /v1/organisations/{id}/send-card` and `send_organisation_card` are the same
capability, also **`admin`**, and the organisation is named by id or key. The
card is built from the graph with your own staff left out, the way every
organisation surface counts (ADR 0036): the name and domain or GitHub org, how
many of the community are in it, the title of the most recent activity by one of
them in the last 90 days (a title, never message text), the three most active of
them by name, the employee count only when BYO enrichment set it, a link to the
organisation's page, and the `Sent by …` footer. Every value is escaped and no
address reaches it: a person whose name is an address is shown by a clean handle
or left off, not masked. An organisation only your staff are in, or one an admin
excluded, is refused with `CONFLICT`; one that dissolved is `NOT_FOUND`.

The destinations, the team-only DM gate and the reporting are the member card's.
The minute is too, one card per organisation per minute, held a different way:
an organisation row is deleted when it dissolves, so the claim is an append-only
`routing.organisation_card_claim` audit row written under the workspace lock, and
a release row gives the minute back when nothing was posted for a fixable
reason. A card that went is recorded as `routing.card_sent` naming
`organisationId`.

## What is not built

- **A generic destination.** Slack only. `MessagePoster` in `@ocmgr/core`
  is the seam a second one would go through, and outbound webhooks are Outpost's
  job (ADR 0017), not routing's.
- **Outreach.** A rule can direct-message your own staff and nobody else. There
  is no version of this that messages a community member, by rule, by test or by
  hand, and it is a restriction rather than a missing feature — see "A rule
  direct-messages your team" above.
- **Digests.** One event, one message. A daily roll-up is a different feature
  with a different queue shape.
- **Threading.** Every card is a top-level message.

## Follow one person

The member page's **Notify me about this person** creates one rule with
`filter.member` and your signed-in email as `destination_user_email`. It
watches all sources unless `source` narrows it; merges are followed. The
recipient must still pass `assertDmDestinationIsTeam` at creation and delivery.
A community member can be the subject, never the DM recipient.

The same operation is `create_routing_rule`, `POST /v1/routing-rules`, or:

```sh
ocmgr routing rule create "Follow Ada" --member MEMBER_ID --connection SLACK_ID --user-email me@ourco.example --json
ocmgr routing rule list --json
```

The rule row names the watched member, read from the profile. The rule the
member page creates is named after your address and a short member id rather
than the person: a rule's name is free text `redact_member()` never reaches,
and a name there would outlive an erasure. Filters remain strict; member and
segment triggers cannot be combined. Names and references appear in cards,
never message text.

### Activity thread labels

`activity_tags` on a routing filter matches any of the named thread tags (name
or id). A tag write requests one `route.evaluate` for the thread root after
commit, and only when a live rule routes on `activity_tags` — a workspace
without one never opens a queue connection for a tag. The existing
rule/activity unique key prevents duplicate delivery. Deliberately tagging an
old conversation may notify a tag-filtered rule created before the tag write.
Ordinary backfills still obey both existing time guards.

A tag only lets a tag-filtered rule announce an event the time guards would not
when the tag was written **after that event was ingested** (owner decision
2026-10-01, CF-ntixvlxd). The exception is an event that arrived through a live
path — a signed webhook, a push that says it is live, or an incremental poll (a scheduled run that
begins its own walk after the connection's first complete ingest, every page of
that walk, or a piece trigger's poll) — which routes whenever the tag was
written: a reply arriving now in a conversation somebody asked to hear about.
A connector whose scheduled walk re-reads the whole source every cycle is not
polling (owner decision 2026-10-01, CF-meduikzl): Discourse, Flarum, Verint,
Circle and Bevy declare `scheduledWalk: reconciliation` in `list_connectors`,
every page of their scheduled walks is a `backfill` run, and their webhooks are
their live path. An old reply first seen on such a walk is history.
The kind is decided by what started the walk, not by the connection's history
(CF-pyqrzzeh): a scheduled run that picks up a cursor somebody else left
mid-history, such as the rest of a manual `ingest --cursor null --pages N`
re-walk, is still a backfill. So is the rest of a poll's walk once somebody
else has moved its cursor mid-chain (a manual re-walk or `run_backfill`). A
poll chain that stopped between pages (a page out of retries, a worker killed
mid-walk) is still a poll when the next scheduled run, or `ocmgr ingest <id>`
at a terminal, resumes its cursor (CF-hyudavmi). This also applies to successive
`ocmgr ingest <id> --pages 1` runs. Each committed cursor names the run that
wrote it. For cursors saved before the writer was recorded, only a matching
queued poll receipt establishes a poll. A backfill or import that brings in the root or
older replies of an already tagged conversation posts nothing for them, and a
tag a page wrote in its own transaction never counts as after its event.
"After" is the order the two rows were written in: a tag and an ingested event
are both stamped by the database's clock when the row is written, after the
workspace fence both writers take (CF-zofblvca), so a tag request that waited
for an ingest page is dated after that page's events, and a page that waited
for a tag is dated after the tag.
A replayed delivery (`replay_inbound`) keeps what the original delivery was: a
replay ingests only what the original never committed, so a replayed webhook,
live push or manual activity arrives now and routes like a webhook delayed by
an outage, and a replayed historical push stays history.
The first delivery of a payload decides whether it is live (CF-ivfzfjhm): a
push is deduplicated on its payload, not on its `live` flag, so pushing the same
payload again with the other flag is a duplicate of the first and keeps what the
first said. The receipt's `live` reports the stored delivery's flag rather than
the request's, and `list_inbound` / `get_inbound_event` (`ocmgr inbound list`,
`ocmgr inbound show`) show `live` on every delivery.

A generic push is **history unless it says it is live** (owner decision
2026-10-01, CF-vexhbvrf). A push of an already tagged conversation's old
replies posts nothing for them; the same push marked live is a reply arriving
now, and routes once:

```sh
ocmgr sources push <connectionId> --file replies.json --json          # history
ocmgr sources push <connectionId> --file replies.json --live --json   # live
curl -s -X POST -H "Authorization: Bearer $OCMGR_API_KEY" \
  -H 'content-type: application/json' --data @replies.json \
  "$OCMGR_PUBLIC_URL/v1/sources/<connectionId>/push?live=true"
```

Over MCP it is `push_source_data` with `live: true`. Common Room compatibility
pushes (`/community/v1`) are always history: their API has no field that says
an activity is happening now. Manual activity a person entered is always live,
and a signed generic webhook (`/webhooks/generic/{connection}`) is a source's own
delivery and stays live. A migration or file import is history.

One consequence is deliberate. Tagging an **orphan** reply (one whose root has
not been ingested yet) routes the orphan, but when its root later arrives by a
backfill, the root does not post: it was ingested after the tag, through a
historical path. Ingest the root first, or tag the conversation again after the
backfill, if the root itself should be announced.


## Thread tone conditions

Activity rules accept `tone: ["negative", "mixed"]` as an any-of condition.
Unjudged events never satisfy it. Settings → Routing has the same Tone picker.
Tone must be explicitly enabled with its own cap; [tone.md](tone.md) describes
calibration and what goes to the BYO provider. A tone written after initial
evaluation enqueues only the event ID and re-evaluates only rules naming tone.
The existing creation-time guards and unique rule/event delivery still apply;
a rule without tone cannot post because of a tone write. Segment movement
rules cannot name tone. No routed card carries words, reasons or probabilities.

### GitHub thread history

Newly ingested GitHub issue and pull-request comments carry the issue number
and join the same `github:<repo>#<number>` thread as the root. Comments ingested
before thread tone shipped retain a null thread reference until re-backfilled.
Until then, needs-reply, busy-thread counts and thread routing may treat those
historical comments separately. No stored history is rewritten automatically.

## From Activity to a draft

“Save as routing rule” opens Settings with the source, event type, tone,
activity tag, actor tag, segment, member and include-team choice visible in the
draft. Event type becomes `event_types`, activity tags become `activity_tags`,
actor tags become `tags`, and include-team becomes `not_team: false`. Nothing
posts until the saved rule is tested and enabled. With no supported filter the
link reads “New routing rule”. Title, date, organisation and needs-a-reply are
named under the form heading as not carried; started-by-member and team-only
are also unsupported and named there when selected.

A segment rule watches arrivals and departures, not contributions by current
segment members. A draft retains incompatible source, event, tone, activity-tag
or member filters visibly and cannot be saved until either those filters or the
segment is cleared. This preserves the existing RoutingFilter contract rather
than silently discarding part of the requested selection.

Saved `tags` and `activity_tags` clauses use stable tag IDs. You may supply names
when saving; reads return IDs and a `referenceLabels` map for display. Legacy
name-based rules are resolved on read and pinned before a rename. Renaming a
tag changes neither activity routing nor segment routing matches.


## Delayed replies and organisation tags

`filter.needs_reply: {"after_hours": 24}` selects unanswered community thread
roots strictly older than the chosen 1–168 hours. It uses the Activity feed’s
question types and thread scope: a null thread reference, a later reply, a
team author, or a thread tagged `handled` excludes it. `route.reply_sweep`
checks every five minutes: each discovery job enqueues at most 200 workspaces
or 200 rules plus one continuation, and each rule page examines at most 200
roots. Workspace, rule and root cursors are separate. Re-enabling a rule
sets a fresh activity cutoff, so questions accumulated while disabled stay
silent; renaming or repeatedly enabling an already enabled rule does not move
it. An uninterrupted enabled period still catches up after worker outages. Repeated sweeps
converge on one delivery per `(rule_id, activity_id)`. The rule and source
creation guards still apply; historical imports are not announced.

`filter.organisation_tags: ["customer"]` matches any tag on any of the actor’s
derived organisations. Names and ids are case-insensitive; saved filters retain
tag ids through renames. A staff-only organisation does not match. Omit `source`
to watch all sources, or supply it to narrow the rule. These filters are activity
conditions and cannot be combined with segment transition triggers.

Both filters are accepted by `create_routing_rule` / `update_routing_rule`,
`POST /v1/routing-rules` / `PATCH /v1/routing-rules/{id}`, and
`ocmgr routing rule create` / `update` with `--filter` and `--json`.

Slack scope failures are fenced by both the delivery lease and the connection’s
permission generation. Verification and re-grant advance that generation; an
older in-flight failure releases its delivery for a fresh attempt instead of
overwriting the newer permissions. The release is recoverable by the sweep if
the immediate retry cannot be queued.
