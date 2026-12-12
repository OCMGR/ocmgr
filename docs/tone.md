# Thread tone

Tone describes a conversation, never a person. OCMGR can ask the instance Jev
provider whether a new event is positive, neutral, negative or mixed.
Your matcher and member profiles do not use the answer.

## Switch it on

The operator configures the instance key, model and allowance described in
[matching.md](matching.md#turning-it-on), and evaluates a representative labelled
sample before enabling the service and after model changes. No instance key
means nothing is sent. Both purposes share one customer opt-out:

```sh
ocmgr workspace settings set --judgment-enabled --json
ocmgr workspace settings show --json
ocmgr usage --json
```

Complete the initial source import before enabling tone if the allowance should
be reserved for live activity. The first backfill of a new Slack, Discourse or
GitHub connection judges newly ingested pages even when the events themselves
are years old. In source order, older pages can spend the entire monthly cap
before live messages arrive. Tone does not use its enablement time as an event
date cutoff; switching it off during import avoids that spending.

Check `judgmentEnabled` and `toneEvaluatedAt`, then `tone.calls`, `tone.cap`,
`tone.remaining` and `tone.hasKey`. The instance allowance defaults to 20000
calls per workspace per UTC month per purpose; zero sends nothing. Calls are
reserved separately for tone and matching under a row lock. A provider call
that receives a 4xx or an unreadable success response keeps its charge; a
transport failure before any response or a 5xx is refunded, reported in
`tone.refunded`. Usage's `months` entries include both purposes for this and
last month, with the historical cap retained. These calls are never billed.

Settings → Matching exposes the opt-out and usage; only an owner may change
the switch. `--no-judgment-enabled` stops both tone and matching judgments and
leaves existing answers in history. It is audited. There is no workspace
provider or cap setting, and no judgment connector to configure.

## What leaves the process, and what stays

The connector already holding the message supplies a transient body. Whitespace
is normalised, then at most 4,000 characters enter a strict state:
`{source, type, is_root, title?, body}`. Messages shorter than 20 characters and
team authors are skipped. Team means a verified email on a configured staff
domain, or the reserved team tag. This check uses the graph at page commit,
before queued matching may link a new account to a known staff member. An
unlinked staff account without its own verified team-domain email (for example
a Slack export account) can therefore be sent to the provider during that
window. Import and match staff identities, or apply the team tag to their
current members, before enabling tone when those words must be excluded. Later
matching cannot undo a provider request that already happened.

The state contains no author name, handle, email, avatar, organisation or thread
history. At most 15 independent events travel in a provider request, with opaque
question IDs. Each question has only the four labels and fixed descriptions.
The provider receives message text: review the
[TypeSafe processing and retention terms](compliance/policies/vendor-management.md#typesafe-processing-and-retention)
before enabling the instance, and use the workspace opt-out to stop this processing.

OCMGR retains the event/thread reference, label, chosen probability, confidence,
provider, actual and requested model, timestamp and a workspace-keyed HMAC of
the normalised body. It never stores an excerpt, reason or body in the graph,
observations, jobs or cursors; never indexes, searches, exports, displays or logs
those words. The pre-existing inbound transport log is ADR 0021's sole
exception: original webhook/push requests expire after 14 days, and erasure
clears attributable retained transport payloads. `storeMessageText` and
`storeText` cannot opt into retaining words.

The pass starts after the page commit, outside a transaction. Failure cannot
fail the ingest or change its counts. Re-reading an event whose keyed hash
matches the saved answer spends no further call. Rotating the workspace vault
key changes future hashes. Labels on erased events are nulled with their
probability, confidence and hash; they disappear from all tone summaries.

## Evaluate on your own conversations

Export event metadata and follow source links to label a sample yourself:

```sh
ocmgr activity --since 2026-09-01 --json
ocmgr tone eval --connection <sourceConnectionId> --labels labels.csv --dry-run --json
ocmgr tone eval --connection <sourceConnectionId> --labels labels.csv --json
```

`labels.csv` has exactly `event_id,label` columns, unique event UUIDs and one of
the four labels, at most 1,000 rows. It contains no words. The first evaluation
command prints eligible IDs, contacts nobody and writes nothing. Remove
`--dry-run` to re-read those events through the selected Slack Web API,
Discourse or GitHub connector, or selected day files of a Slack export ZIP.
No ingest cursor moves. Served file reads stay inside `OCMGR_IMPORT_DIR/<workspaceId>`.
`--max-calls 40` bounds the run in addition to the workspace monthly cap.
Without a provider to ask (no instance key or cap, or a workspace that opted
out of judgment) the run is refused with `CONFIG`, as `judgment eval` is.

Read `agreement`, `per_label` precision and recall, confidence `buckets` and
`models`, together with labelled, eligible, answered and skipped counts. Missing
source events and events without usable bodies remain skipped. Null metrics
mean no supporting examples, not zero accuracy. `truncation` says whether the
evaluated events reached either character limit: `states`, `overLimit`, `rate`,
`overByMax`, `largest` and `splitCalls` against the 100,000-character provider
state limit (`MAX_STATE_CHARS`; an event over it is not sent, never trimmed),
and `bodiesAtLimit` against the 4,000-character `bodyLimit` the connector
applies before tone sees the words — how much was cut from those is not
knowable after the cut. Evaluation re-asks the source
and provider; saved tone rows are not a labelled dataset. No evaluation samples
or answers are saved. Only a successful Jev run records an evaluation timestamp.
The Activity chip and Matching settings say **uncalibrated** until then. The
owner may enable tone before evaluating it; the timestamp is not an accuracy
claim. The gated `--provider fake` supports testing and does not set that marker.

REST uses admin-scoped `GET /v1/activity/tone-eval?connection=…&labels=…&dryRun=true`,
where `labels` is a URL-encoded JSON array of `{event_id,label}` objects. MCP is
`evaluate_tone` with the same input fields. Neither accepts message bodies.

## Read and route conversations

```sh
ocmgr activity --tone negative mixed --json
ocmgr activity export --tone negative --format csv --json
ocmgr activity threads --json
ocmgr tone summary --segment support --days 30 --json
ocmgr tone summary --organisation <organisationId> --days 30 --json
```

Activity JSON returns `tone: {label, confidence} | null`; CSV adds tone label and confidence
columns. Unjudged events do not match a tone filter. Busy threads return the
latest judged label and the count of negative events in the filtered window.
Activity reads, thread reads and exports accept `member_id` with a tone filter,
and a member-scoped thread read returns each thread's latest label and negative
count exactly as the workspace read does: a label describes an event, and the
same event reads the same whichever filter reached it. Scoped to `member_id`,
those are one person's judged events, and a summary over a segment or
organisation of one member counts that member's conversations. That is accepted
as the product (ADR 0038's 2026-10-01 decisions, CF-jtcdkucm and CF-qgfjrgvd):
there is no member tone field, sort, segment field or average, no minimum group
size and no nulling of member-scoped reads.

```sh
ocmgr activity --member <memberId> --tone negative --json
```

The summary requires exactly one segment or organisation and counts threads
by their latest judged event, excluding staff and erased events. It lists at
most 100 negative conversations, newest first. The segment Activity tab and
organisation Activity tab show the same card.

A label under 0.5 confidence is **unclear** everywhere it is read (CF-kpgudnwf,
CF-zkjlietp): the web chip says "unclear", busy threads report `tone: "unclear"`
for a thread whose latest label is one, the summary counts it under no label
(and reports how many such threads there are as `unclear`, so `by_label` sums
to `threads` minus `unclear`),
the activity `tone` filter selects it only as `unclear` (never as its raw
label), and no routing rule fires on it. The event itself still returns the raw
label and its confidence.

Use routing filter `{"tone":["negative"],"not_team":true}` on an activity rule.
The Tone picker in Settings → Routing creates the same condition. A late tone
answer re-evaluates only rules that name tone; ordinary rules do not fire from
that metadata write. Existing history guards still apply, and the same
rule/event pair produces at most one delivery. Segment movement rules refuse
tone conditions. Routed cards never include message words, excerpts, reasons
or probabilities.

## History is a separate hand-off

This release starts with newly ingested source pages. A process that dies
between commit and judgment leaves an unjudged event; the words are gone.
There is no `ocmgr tone catch-up` or `tone backfill` command. A future history
backfill would have to re-read the source, with its own estimate and explicit
scope. Evaluation re-reads only a labelled sample and does not fill history.

Concurrent deliveries take transient per-event PostgreSQL session locks before
checking the keyed hash. A competing process skips events already being judged.
The lock holds no transaction during the provider call, contains only workspace
and event IDs, and vanishes if the process exits. At most a quarter of a
process's database pool is ever parked on provider calls this way; further
passes wait without a connection, and past 64 waiting they are skipped and the
events stay unjudged. The compatibility activity push returns before its pass
finishes. Tenant reads and writes remain
short transactions on that connection; routing runs after it is released. A
failed attempt leaves no answer, and a later live delivery may try again.

## Source body formats

HTML is converted to transient text before whitespace normalization and the
20-character minimum: DEV HTML fallbacks, Flarum `contentHtml`, Stack Overflow,
Vanilla, Verint, Bettermode content mappings, Gainsight CC content and Meetup
event descriptions. Circle prefers `body_plain_text`; otherwise it extracts the
nested `body.html` or `body.body` (or string body/description) as HTML. Attributes,
scripts, styles and comments never become tone evidence. Circle and Meetup
descriptions may be HTML or plain text: one containing `<` followed by a letter,
`/`, `!` or `?` with a later `>` (or `<!--`, or an entity) is parsed, and a
`<word>` that is not an HTML element is kept as the literal text it was
(CF-mhpikuez). A custom element (a name with a hyphen, such as Circle's
`<action-text-attachment>`) or a tag with an attribute value is markup, so its
attributes are dropped like any other. Slack and Markdown stay plain.

The format audit used the vendors’ contracts:
[Circle posts](https://api.circle.so/get-started/concepts/posts),
[Circle Admin examples](https://api.circle.so/apis/admin-api/quick-start),
[Bettermode content mappings](https://developers.bettermode.com/docs/guide/tutorials/create-post/),
[Gainsight CC OpenAPI](https://api2-eu-west-1.insided.com/v2/swagger.json) (content can contain resolved embed HTML), and
[Meetup event descriptions](https://help.meetup.com/hc/en-us/articles/39790436736525-Creating-an-event).
[Gradual’s forum reference](https://developers.gradual.com/publicApi/30-API-References/60-Forum)
provides string content and plain-text examples without an HTML format promise.
Its transient strings retain the plain-text path; interpreting every angle-bracket
sequence as HTML would discard literal text without a source contract for doing so.
