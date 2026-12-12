# Native community connectors

The `vanilla`, `bevy`, `gainsight-cc` and `gradual` packages use the same connection,
verification, discovery, ingestion and replay interfaces as Discourse.
Provider acceptance requires sandbox evidence; unit fixtures alone do not establish
Common Room parity.

## Shared operation

Run `ocmgr connection setup <kind> --json` for the provider's inputs and human steps.
Create the connection with `ocmgr connection create --kind <kind> --config '<json>'`,
storing credentials through the connection's secret inputs in the vault. Then run:

```sh
ocmgr connection verify <connectionId> --json
ocmgr connection discover <connectionId> --json
ocmgr ingest <connectionId> --pages 1 --json
ocmgr ingest <connectionId> --json
```

The same operations are available through REST and MCP. With a live core worker,
new enabled connections start automatically and complete imports are polled every
15 minutes. Each provider page commits its observations, activity, cursor and durable
checkpoint together. Terminal feed checkpoints survive a `null` continuation cursor.
Queued continuations resume the latest committed progress if a manual importer
has advanced it, and stop if that importer has already completed the cycle.
Rate-limit responses defer the page queue; they do not advance its cursor. Set
`enabled: false` with `connection update` to stop automatic sync. An import's
elapsed time depends on its history and the provider's quota; the cadence is not a
15-minute completion guarantee.

The existing polling clock in `piece_states` also serves these native sources;
the native adapters execute through the ordinary backfill page queue, not the
third-party piece runner. No new queue service or database is required.

Native webhook URLs are `/webhooks/<kind>/<connectionId>`. Intake authenticates the
raw bytes before committing a durable receipt and acknowledging it. Provider API
lookups happen asynchronously after acknowledgement. Stored verified deliveries can
be replayed without applying the original delivery's freshness window again.
Gainsight's callback additionally requires its `event` query parameter; this is
preserved through replay. Gainsight CC's `username` is the community handle and
is written as the `handle` only; a person's `name` comes from a display-name
field (`displayName` or `display_name`) when the user record carries one, and is
absent otherwise, never a copy of the handle (owner decision, CF-iajpjrum (7)).
Accounts imported before this change keep the name observation they already
have; observations are append-only. Credentials and private response bodies never enter error
messages. Content bodies are discarded by the adapters; the durable gateway's raw
transport retention and erasure controls still apply to webhook payloads.

## Existing connectors use the shared infrastructure

Runtime behavior follows connector capabilities. Durable intake, replay, atomic
page/checkpoint commits, scheduling and rate-limit recovery are shared; provider
authentication, pagination and event mapping remain inside adapters. A page
continuation cursor is separate from a completed-cycle watermark.

Existing API connectors now declare durable state and use the same revision
checks as the four new connectors. Polling is a separate capability, so adding
durable state does not start recurring provider calls. No existing connection is
automatically opted into polling by this upgrade.

| Connector | Shared behavior | Recurring sync |
|---|---|---|
| Discourse | Authenticated intake, durable replay with instance checks, atomic page state | Optional daily full reconciliation; existing presence schedule remains separate |
| GitHub and Slack API | Adapter-owned verification, existing challenge/installation behavior, durable replay and atomic page state | Webhook-driven updates and explicit backfills; no automatic historical scans |
| Discord | Atomic per-channel completed message watermarks, queued rate recovery | Optional 15-minute polling; current members and active thread metadata also reconciled |
| Stack Overflow | Atomic completed-cycle activity watermark, queued rate recovery | Optional 15-minute polling of changed questions and their answers, including new replies to old questions |
| DEV and Meetup | Atomic page state and queued rate recovery | Explicit full reconciliations; no unsupported incremental filter |

Generic push sources use the shared verification contract and durable intake
without polling. Reviewed pieces explicitly declare durable state and retain their
existing polling and trigger lifecycle in the same scheduler.
CSV, Slack exports, Common Room migrations and paid enrichment should keep their
purpose-specific execution rather than acquire recurring polling by default.
Enable supported recurring sync through the existing connection config:

```sh
ocmgr connection update <connectionId> --config '{"enabled":true}' --json
ocmgr connection show <connectionId> --json
```

Set `enabled:false` to stop automatic polling. Explicit `ocmgr ingest` remains
available. Scheduled continuations recheck enablement, and a source stopped while
a provider request is in flight cannot be reactivated by its completion. Failed
enqueue attempts become eligible at the next sweep; crashes expire a short lease.
Discourse forum URLs and the `idp` namespace are identity scope: use a new
connection for a different forum or identity provider so its numeric account IDs
cannot reuse the previous population's identities or SSO references.

Vanilla, Bevy and Gainsight CC now bind partial cursors to their query scope.
An in-flight cursor from before that validation was introduced must restart with
`ocmgr ingest <connectionId> --cursor null --json`. Re-reading history deduplicates
existing observations and activities. Completed checkpoints with a different or
missing scope trigger reconciliation instead of applying an unrelated watermark.

Incremental polling does not reconstruct all historical edits, deletions or
reactions on old content. The exact coverage and recovery behavior are documented
for [Discord](../packages/connectors/discord/POLLING.md),
[Stack Overflow](../packages/connectors/stackoverflow/POLLING.md) and
[Discourse](../packages/connectors/discourse/README.md). Provider acceptance and
Common Room parity remain separate from adopting the runtime.

## Higher Logic Vanilla

Example configuration: `{"baseUrl":"https://community.example.com"}`. Store
`apiToken` (a dedicated service-account personal access token) and optional
`webhookSecret`. The environment fallbacks are `VANILLA_API_TOKEN` and
`VANILLA_WEBHOOK_SECRET`.

The reader walks users, discussions and comments in ascending primary-ID order,
using ID range filters rather than shifting page offsets. All accessible members
are included, including accounts that have never posted. `emailConfirmed` is the
only basis for a verified email claim, and only with `trustEmailConfirmed: true`:
Vanilla's confirmed flag defaults to true and is cleared only on a forum that
requires email confirmation at registration, so set it only for such a forum. Initial history has no arbitrary lookback
cutoff. Subsequent cycles separately query creation and update dates, with a
five-minute overlap and a frozen upper bound. Pinned discussions use mixed ordering.
Reactions are paginated separately for each discussion/comment and carry their
actor, original timestamp and parent record. Self-reactions do not create a
relationship to another person. Set `reactions: false` if the Reactions add-on is
unavailable; this is a reduction in coverage.

User, discussion and comment webhooks hydrate API records after authenticating
`X-Vanilla-Signature`. Retries deduplicate by signed body hash, not `X-Vanilla-ID`, which
identifies a delivery attempt. `X-Vanilla-Event` is unsigned metadata and cannot
select a record, skip hydration or create another receipt. The signed body must
identify exactly one nested `user`, `discussion` or `comment` with its matching
ID, or one unambiguous top-level `userID`, `discussionID` or `commentID`.
A comment may also carry its parent discussion, flat (`discussionID` beside
`commentID`) or as a nested `discussion` object beside the nested `comment`
whose own `discussionID` names it; the comment is the subject. Any other pair of
subject envelopes, or competing user/post IDs, is refused. The nested shape is
inferred rather than captured: Vanilla's webhook article documents events,
headers and signing but not the body, so it is pinned as a test fixture
(`packages/connectors/vanilla/test/fixtures/webhook-comment-with-discussion.json`)
until a real delivery can be recorded.
Unknown or ambiguous payloads remain failed receipts for review and replay.
Canonical API HTTP 404 or 410 means the record is absent and preserves existing
graph history; authentication (401), permission (403) and other provider
failures remain retryable failures, because a token that lost access is not a
deleted record.
Identical signed bodies necessarily share a receipt during the 14-day intake
retention window, even if a header claims a different action. Polling and full
reconciliation recover later changes without trusting that header. This version
does not claim accepted-answer, article, badge or
group-event coverage. Every 24 hours a complete reconciliation revisits old posts
and their reactions even if the post itself has not changed (`fullSyncHours` is
configurable). Reaction additions on unchanged posts can therefore lag the normal
15-minute poll; removed reactions do not fabricate reversal events.

API details were checked against the schema embedded in Vanilla's current
[API v2 reference](https://success.vanillaforums.com/kb/articles/1842-api-v2-endpoints),
including primary-ID range parameters, `pinOrder`, nullable update dates and
reaction actors. See also the vendor's [date filters](https://success.vanillaforums.com/kb/articles/45-date-filters)
and [webhook authentication and add-on setup](https://success.vanillaforums.com/kb/articles/262-webhooks).

## Provider acceptance checklist

Before describing a connector as Common Room parity, capture redacted sandbox
evidence for complete history, inactive members, all required activity types,
parent/actor attribution, multi-page resume, a terminal checkpoint followed by a
new incremental event, a duplicate webhook, a rate-limit deferral, and an
unauthorized delivery rejected before persistence. Reconcile member and event
counts against source exports and record any permission or plan restrictions.
Gaps against Common Room's coverage remain release gates rather than being
hidden behind a connector's presence in the registry.


### Luma calendar polling and signed webhooks

Luma is a native `community` source, with global Luma user IDs and `guest:<id>`
fallbacks. Its required credential is the vault `apiKey`; signed webhooks also use
the optional `webhookSecret`. Setup, verify and ingest
use the standard CLI/REST/MCP connection surfaces; see [Luma setup](connectors.md#luma).
The calendar event list populates non-personal `community_events`; two paged
guest passes emit registration and attendance with explicit attendance basis.
Online join-link clicks are proxies, not confirmed participation. No event
descriptions or registration-answer text are retained. The fixed public API
origin, 350 ms pacing, deferred 429s and bounded response reads apply on every
request. Real-calendar entitlement and payload validation remain owner checks.

Luma optionally accepts signed event and guest webhooks using its
[published HMAC-SHA256 contract](https://help.luma.com/p/webhooks). Store
`webhookSecret` in the vault and prepare the URL with `connection webhook`.
The endpoint checks the signed timestamp and original bytes, strips excluded
fields before durable storage, and deduplicates by the original payload hash.
Polling remains enabled. Refunded or declined guest deliveries supply the
observed cancellation time that polling cannot supply.


### Tightknit is a Slack stream

No connector kind is added for Tightknit. Its site-authored posts fill the bot
message gap on the existing Slack connection, keyed by the same channel and
Slack timestamp and resolved only to existing Slack identities. The optional
vault key is `slack.tightknitApiKey`; `tightknit.enabled` defaults off. Feed and
post pages use the documented zero-based page envelope and at most 50 records.
Per-feed watermarks advance only after the feed walk completes. A walk stops
only after a whole page older than the watermark by each post's latest
timestamp that could be the sort key (one the page shows out of order cannot
be), not at the first older post, because the contract does not say
which timestamp `sort=newest` orders by (a late Slack import has an old
content time and a new import time). Only feeds
mirroring a channel inside the Slack connection's own scope (public, unarchived,
selected) are read; a private-channel feed is never requested. Replies,
accepted-answer annotations and member/email ingestion are outside this stream.

### Gradual forum reply coverage

Forum collection defaults to enabled (`forum: false` disables it). After the
four incremental feeds, each import/poll pages published forum posts and
comments in creation order. Author emails are resolved through Gradual's
`GET /users?email=…`; only a returned stable `userId`, with a matching returned
email, becomes an identity. Missing users are counted, never keyed by email.
A comment contributes a labelled response to its opening post. Nested recipients
and unvalidated webhook schemas remain unsupported. `connection verify` reports
whether a sample author lookup could be validated.

Full forum reconciliation catches comments on old posts, at the cost of
additional requests per page and distinct author. Pagination is not a source
snapshot; later polls reconcile shifting pages. Initial imports obey `startTime`.
Message text remains transient. The reader follows the published
[forum](https://developers.gradual.com/publicApi/30-API-References/60-Forum/) and
[user lookup](https://developers.gradual.com/publicApi/30-API-References/10-Users/)
contracts; live tenant validation is separate from fixture tests.
