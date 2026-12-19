# What the Outbox can verify

Reviewed 19 December 2026 against Datum's 39 registered connector kinds, the Tightknit companion, and outbound delivery paths. This is a public API and code review. We have not exercised paid tenant endpoints or enabled any new source scopes. A product can have a detailed dashboard without exposing the same data to an integration.

## What a community manager can rely on

Suppose a new member joins and an agent is meant to welcome them and add them to a programme. **Received** means the trigger reached its destination. **Reported** means the agent told Datum what happened. **Confirmed** means Datum saw a matching provider result for that specific action. An agent can still need help after a successful write. A member finishing the programme is a separate outcome. Neither a tag nor an RSVP explains who caused it.

Workflow support is available by default. Each MCP subscription or paired webhook needs its own enabled reporting plan. The deployment switch `OCMGR_WORKFLOWS=off` pauses reporting on the API and worker. External alerts and trace links are separate opt-ins. Opening a run shows up to 20 recent visible actions and their evidence. Report-only credentials get an acknowledgement. Member history remains accessible after operational run details expire.

To get independent evidence, report an approved or attempted action with a stable operation key, the member and, where available, the run. Use the returned `action_id` on the matching send (`--action-id` in the CLI). A dry run validates the binding without consuming it. Reuse the original operation and delivery on retry. Sending without a binding still works. A sink receipt can appear on the delivery even when there is no action to upgrade.

## Receipts implemented in this change

| Destination | Action | Evidence and limit |
| --- | --- | --- |
| [Slack Web API](https://docs.slack.dev/reference/methods/chat.postMessage/) | `team_card` | A post returned the intended conversation and a message timestamp. An exact connection, channel and timestamp match from an existing Tightknit feed can add corroboration. This only covers a team post. |
| [Microsoft Teams](https://learn.microsoft.com/graph/api/chat-post-messages?view=graph-rest-1.0) | `team_card` | The selected chat returned a message ID. Neither chat receipt proves that anyone read the card. |
| [HubSpot](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/contacts/guide) and [Salesforce](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/apexcode/resources_sobject_upsert_patch.htm) | `contact` | A successful linked member upsert with a provider record ID confirms that a CRM record was saved. It says nothing about email delivery. Missing identifiers leave the action reported. |
| [Google Sheets](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/append) | `profile_sync` | Appends and [updates](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/batchUpdate) require one row and the expected cell count. No proof from a guessed row number, duplicate matches or a no-op. |
| [BigQuery](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/DmlStats) | `profile_sync` | Completed single-delivery job with one inserted or updated row and no deletes. |
| [PostgreSQL](https://www.postgresql.org/docs/current/dml-returning.html) | `profile_sync` | One constant returned by the individual upsert. The query never returns the member's fields. |
| [Snowflake](https://docs.snowflake.com/en/en/developer-guide/sql-api/reference) | `profile_sync` | Successful single MERGE with named insert and update counts totalling one. Missing counters or a pending statement do not qualify. |
| [Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html) | `profile_sync` | Successful PUT with an ETag for the delivery's object. The object was stored. A downstream import remains unknown. |

The warehouse paths require an individual member upsert. Batch counts cannot identify a member. The worker checks the original binding, tenant, mapping, member, action type and delivery again. A confirmation cannot complete the whole run. Evidence contains typed facts. The Slack comparison uses a digest. The action record does not collect message content, access tokens, sheet cells, ETags or provider responses.

## Where to look for independent outcomes

### Tightknit on Slack

The [v1 activity list](https://docs.tightknit.ai/v1/api-reference/activity-logs/list-activity-logs) is the discovery API. [Retrieve by ID](https://docs.tightknit.ai/v1/api-reference/activity-logs/retrieve-activity-log) is useful for an individual check or repair when we already have an `alog_…` reference. It would be wasteful to call it for every item in a page. The schema has 29 event types including journey and milestone completion, awards, registrations, Slack posts and replies, channel joins, moderation and custom activity. Initiator and recipient can be different or absent. A workflow bot flag can identify a bot account but cannot identify a run.

The current Slack companion reads selected feeds via the legacy Admin API. This change uses its existing thread facts. **It does not start reading the whole v1 activity log.** Enabling a public feed does not imply permission to collect community-wide logs, login attempts or private snippets.

For a v1 extension, let the owner choose the programme and outcomes. Validate the community and linked Slack workspace first. Request only selected event types. Page newest first via `starting_after` with a fixed upper bound on `created_at`, overlap the next window and deduplicate by connection and log ID. Advance the watermark after the last committed page. Display `occurred_at` for late records. Use the minimum member expansion required to resolve a known Slack identity and discard other fields. Skip forgotten or ambiguous subjects. Handle [versioned metadata](https://docs.tightknit.ai/activity-logs/versions) by event type. Never store the generic metadata object.

For “Did they finish onboarding?”, use [journey achievements](https://docs.tightknit.ai/v1/api-reference/journeys/list-journey-achievements) and [milestone achievements](https://docs.tightknit.ai/v1/api-reference/journeys/list-milestone-achievements) for reconciliation. Match exact programme and member IDs. Show the fact as a member outcome. An agent's own [custom activity](https://docs.tightknit.ai/v1/api-reference/custom-activities/create-custom-activity) remains self-reported even if the service stored it. For direct action confirmation require a provider object reference bound to the original operation and a matching event, actor and subject. Missing evidence means unknown.

### Circle and Gainsight Customer Communities

- [Circle Data API](https://api.circle.so/apis/data-api) and its [OpenAPI schema](https://app.circle.so/data_api/docs/openapi.yaml) expose events including member tags, comments and messages, plus separate visit and analytics streams. Increment on creation time, display trigger time, deduplicate by event ID. The chat event carries room and message identifiers. Neither proves a particular workflow or a reader. The existing configured live attendance webhook only supports an attendance claim. Exclude setup probes. Broader events need Data API access.
- [Gainsight Customer Communities](https://api2-eu-west-1.insided.com/docs/) exposes content, subscriptions, answers, groups, events and gamification. The six published specifications reviewed cover 339 paths. The existing authenticated webhook reader can hydrate a topic and reply. An exact reply ID and question ID can support “answer selected” after checking current state. I found no general workflow execution feed in these specifications. Gainsight CS is a separate product.

Circle also has [per-member task history](https://help.circle.so/p/workflows/workflow-management/view-task-history-of-workflows) in its dashboard. A configured [workflow webhook](https://help.circle.so/p/workflows/workflow-setup/configure-automation-workflows-to-send-webhooks) can mark an explicit checkpoint. Neither the dashboard nor an isolated checkpoint establishes that all subsequent steps ran.

## Other sources and execution history

The entries below are integration opportunities. The new code does not poll these APIs. The best candidates expose a durable execution or object ID that an agent can return at dispatch time.

| Source | What to use and what it would tell a manager |
| --- | --- |
| GitHub | [Actions runs](https://docs.github.com/en/rest/actions/workflow-runs) and [jobs and steps](https://docs.github.com/en/rest/actions/workflow-jobs) are the strongest fit for step reporting. Bind repository, run ID, attempt and job ID, follow reruns separately and use read-only Actions access. For [issue comments](https://docs.github.com/en/rest/issues/comments), require the comment ID and author. |
| Slack | [Workflow app activities](https://docs.slack.dev/reference/methods/apps.activities.list/) include function and workflow executions. This requires the app's service token. A normal Slack community bot cannot infer workspace-wide runs. [Audit logs](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/) also cover administrative actions like publishing. |
| Teams | [Power Automate run metadata](https://learn.microsoft.com/power-automate/dataverse/cloud-flow-run-metadata) is a promising separate Dataverse integration for applicable flows. Require environment, flow and run IDs and explicit access. Teams chat access alone supplies no such permission. |
| Salesforce | [Flow execution](https://developer.salesforce.com/docs/platform/object-reference/references/eventlogfile-supported-event-types/object-eventlogfile-flowexecution.html) and [flow error events](https://developer.salesforce.com/docs/platform/platform-events/guide/sforce-api-objects-flowexecutionerrorevent.html) could surface downstream failures. Check entitlement, interview identifier and visibility. A CRM save remains a separate fact. |
| HubSpot | [Workflow history](https://knowledge.hubspot.com/workflows/understand-your-workflow-details-page) can help a human investigate. The [old log events endpoint was retired](https://developers.hubspot.com/changelog/upcoming-sunsets-ftp-folders-and-workflow-log-events). Use a paired callback with an explicit step ID unless a supported execution API is available. |
| Gradual | [Workflow Builder](https://support.gradual.com/en/articles/13793706-workflow-builder) shows action failures in its activity log. [Outbound webhooks](https://support.gradual.com/en/articles/10071335-outbound-webhooks) can establish events like a waitlist join. I could not verify a public execution-history reader. |
| [Discourse](https://docs.discourse.org/) | Check topic and post IDs, author and deletion status. A visible reply does not prove a notification was read. |
| [Vanilla](https://success.vanillaforums.com/kb/articles/1966-api-v2-integration-cookbook) | Match discussion or comment ID and actor. Ignore private spaces beyond the connection's approved scope. |
| [Bettermode](https://developers.bettermode.com/docs/guide/webhooks/post-webhooks/) | Post creation, change and removal signals can reconcile an exact returned post. Require a verified webhook and community match. |
| [Flarum](https://docs.flarum.org/rest-api/) | Read a known post or discussion under the authorized identity. Availability of plugin-specific actions varies by installation. |
| [Verint](https://community.telligent.com/community/12/a/developer-training/c/webhooks) | Use a configured content webhook to re-read the exact entity. Event availability depends on installed applications. |
| [Discord](https://docs.discord.com/developers/resources/message) | A message lookup needs a channel and message ID and permission to see it. Confirm authorship. No message body is needed. |
| [DEV / Forem](https://developers.forem.com/api/v1) | A published article or comment can be checked against a known ID and author. Publication and readership are separate. |
| [Stack Overflow](https://api.stackexchange.com/docs) | Bind site and answer ID. An answer being accepted is a later, reversible community outcome. |
| [Reddit](https://www.reddit.com/dev/api/) | A post or comment identifier can support a visibility check under the authorized account. A missing item might be private or removed. |
| [YouTube](https://developers.google.com/youtube/data/reference/rest/v3/commentThreads/insert) | Check thread or comment ID and channel. Moderation can change visibility after creation. |
| [Bevy](https://help.bevy.com/hc/en-us/articles/38500256349463-When-Bevy-sends-a-webhook) | Select registration and attendance events supported by the account. Link the event and participant, and distinguish registration from attendance. |
| [Luma](https://docs.luma.com/reference/webhook_guest_registered) | Match event and guest IDs and reconcile [guest updates](https://docs.luma.com/reference/webhook_guest_updated). A registration cannot confirm a particular invitation. |
| [Meetup](https://www.meetup.com/graphql/) | Scope RSVP state to event and member. Check API access for the organization and preserve cancellations. |
| [Zoom](https://developers.zoom.us/docs/api/meetings/events/) | Link the webinar occurrence or session and participant. Registration, join and attendance are distinct. Rejoining must not create another success. |
| [Calendly](https://developer.calendly.com/docs/webhooks/overview) | Follow invitee and event URIs through creation, cancellation and rescheduling. A scheduled meeting does not establish attendance. |
| [Typeform](https://help.typeform.com/hc/en-us/articles/360029573471-Webhooks) | Bind the response and form to an opaque reference included in the link. Confirm submission without retaining answers or trusting a typed email address. |
| [PostHog source](https://posthog.com/docs/data/events) | A selected product event with a unique correlation property can establish an observed event. A client-generated event can still be a reporter's assertion. |
| Enrichment | [People Data Labs](https://docs.peopledatalabs.com/docs/person-enrichment-api), [Apollo](https://docs.apollo.io/reference/people-enrichment) and catalogue-mapped MCP lookups can evidence a lookup result. Avoid persisting returned profile data in Outbox. A match is unrelated to outreach. |
| Generic push or webhook | A paired authenticated workflow reporter can send ordered checkpoints. Ordinary source payloads stay source data. They cannot assert provider confirmation. |
| Slack export, Common Room migration, CSV | These three historical inputs have no live acknowledgement channel. Display import provenance. Never trigger confirmations by replaying old records. Fixture connectors are synthetic. |

### Analytics and event destinations

| Destination | Safe claim |
| --- | --- |
| [Segment](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api) | A request was accepted. Retain a deduplication key where supported. A downstream destination might still reject it. |
| [Amplitude](https://amplitude.com/docs/apis/analytics/http-v2) | Upload counts can help diagnose ingestion. Even a count of one cannot prove a later cohort or automation ran. |
| [Mixpanel](https://docs.mixpanel.com/docs/overview/capture-events/track-events) | A track response concerns event submission. Require an independent object lookup to prove another operation. |
| [PostHog analytics sink](https://posthog.com/docs/api/capture-v1) | Capture acknowledgement covers submission. Verification would require separate read access and a unique event reference. |
| Outpost webhooks, MCP events, routines and gateways | Show the delivery result and any observed call separately. Execution history needs explicit progress reports or a trusted integration. A trace ID or successful tool response alone is insufficient. |

## Recommended integration order and cost

1. Ask the reporting workflow for an opaque provider reference at the step that starts the work. Pair it with the connection, operation and expected subject before looking up results. Keep references out of user-editable labels. Offer a permission-checked deep link for investigation.
2. Start with GitHub Actions for run history and Tightknit v1 for onboarding outcomes. Then try Circle, Gradual and event registrations. Prefer an existing signed event when available, followed by an authenticated fetch for the exact record. A failed lookup or missing permission should leave the outcome unknown. Keep member outcomes visibly separate from agent attribution.
3. Reconcile asynchronously in bounded pages with per-connection rate limits, idempotency, deletion handling and a backfill boundary. Recheck access on read and stop when disconnected. No automatic provider polling or new credentials were added here.
4. Plan database storage for member actions, links, evidence and their indexes for the life of the community. Estimate growth from daily action count times measured bytes per action including indexes, plus backups and replicas. Measure actual sizes with PostgreSQL relation statistics after a representative import. Erasure removes the member association. Contributions and their analytics stay unchanged. Detailed dispatch, run and step records still expire after 14 days.
5. The added receipt checks use existing responses, a nullable delivery field, indexed lookups and the existing worker. Tightknit reconciliation adds a batched lookup per eligible feed slice. No new service is required. Monitor worker lag, page latency, database growth and write throughput before increasing volume. A future historical sync would add provider traffic and worker load and needs a separate budget.
