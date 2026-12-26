# What the Outbox can verify

Reviewed 19 December 2026 against Datum's 41 registered connector kinds, the Slack feed companion, and outbound delivery paths. This is a public API and code review. We have not exercised paid tenant endpoints. These opt-in integrations use separate credentials. A product can have a detailed dashboard without exposing the same data to an integration.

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

## Set up Community outcomes

In **Settings → Sources**, add **Tightknit** or **Slack workflows**. Name the connection so your teammates can tell which community or workflow it covers. Verify access and run the initial sync. Open **Automations → Runs** and choose **Independent Slack runs** to see Slack results, or **Tightknit journeys** to follow members through a journey. Single Tightknit milestones, awards and registrations are in **Activity → Milestones & events** and in a member’s History. Select a record to inspect its evidence. Both sources poll every 15 minutes when enabled. Pausing a connection stops new collection. Turning off workflow reporting prevents reads from either source.

### Tightknit

Use a v1 Admin API key with access to the activity log, journeys and member details. Enter the community name exactly as returned by [the API key endpoint](https://docs.tightknit.ai/openapi-v1.json). This is a standalone source. You can keep the Slack companion for public feed titles and answers.

Pick the smallest useful set. **Journeys** includes milestones and journey completions. **Awards** records recognition once, against the recipient. **Registrations** includes cancellations. **All** combines only these three categories. The first sync covers the preceding 30 days of newly recorded events. The connector imports the participating member's name. Email matching is optional, off by default and uses unverified addresses. Review potential duplicate members if you also have a Slack roster. An action appears in the member timeline when the identity can be resolved. It never increments the member's contribution count.

**Journeys in Automations.** With **Journeys** or **All**, each member's way through a journey is one run. The run ID stands for the connection, the journey and the Tightknit member. Tightknit's guide describes no way to repeat a journey, and it keeps the first completion. Opening a run lists the journey's milestones in order with the time each was reached.

- A run starts at the first milestone the member reached. Tightknit does not report when somebody joined a journey.
- **In progress** changes to **Completed** when Tightknit reports the journey completion. Reaching every milestone is not enough, because an edited journey can leave a member without a completion.
- **Stalled** is Datum's own reading: no milestone for the number of days in the source's settings (7, 14, 30, 60 or 90, default 14). An owner changes it on the source's page, under **Collection**. The days end at the last read, so pausing the source stalls nobody. A new milestone returns the run to **In progress**. Tightknit reports no failures, so a journey never shows as failed and never opens an issue in **Needs attention**.
- Progress comes from the [milestone](https://docs.tightknit.ai/v1/api-reference/journeys/list-milestone-achievements) and [journey](https://docs.tightknit.ai/v1/api-reference/journeys/list-journey-achievements) achievements, because the documented activity log does not say which journey an entry belongs to. The first sync reads all of them, so that earlier milestones count, and runs appear when it is complete. Later syncs read what is new. If the key cannot read journeys, the rest of the sync continues and the source says what is missing. Datum keeps the names of journeys and milestones, and the member and time of each achievement. A deleted milestone stops counting towards progress.

The [v1 activity list](https://docs.tightknit.ai/v1/api-reference/activity-logs/list-activity-logs) supplies the records directly. Page by creation time and display the occurrence time. The worker rechecks the community name before each page. It requests the selected event types and minimal relation expansions. Expanded responses may contain additional personal fields, which the parser discards. It skips forgotten or missing identities. The [single-record endpoint](https://docs.tightknit.ai/v1/api-reference/activity-logs/retrieve-activity-log) would be useful for targeted investigation, but no per-record requests are needed during sync. The [metadata changelog](https://docs.tightknit.ai/activity-logs/versions) explains why generic metadata and text snippets should stay outside the action log. The integration does not ingest sign-ins, message text, duplicated legacy badges or self-reported custom events.

### Slack workflows

Choose one community workflow such as newcomer onboarding. Enter its workspace ID (`T…`), workflow app ID (`A…`), workflow ID (`Wf…`) and a service token obtained through the Slack CLI. [Slack’s app activities API](https://docs.slack.dev/reference/methods/apps.activities.list/) is specific to workflow apps. A standard community bot token is insufficient. This path does not use organization-wide admin logs. Verification checks API access. An empty response cannot establish that the selected workflow ID is correct. Run it once and check Outbox.

The initial sync reads up to 24 hours subject to Slack availability. The connector filters at Slack and again locally. It groups trusted Slack execution and step records by connection and trace ID, discards inputs, outputs, actors, message text and developer logs, and stores digests for correlation. A completed step alone cannot establish the result of a run. A failed execution opens a grouped issue in **Needs attention** with a link to the record. A later successful correction for the same execution recovers that occurrence. A different successful execution leaves the original incident available for review.

Slack’s actor identifies who started a workflow. Datum does not assume the actor was the member receiving help. Neither provider is automatically credited to an unrelated Datum trigger. The integration never guesses links based on time or similar names.

### Programmatic use

Use the normal connection create, verify and backfill operations with kinds `tightknit` or `slack-workflows`. Supply secrets through the credential store. Tightknit config takes `communityName`, `selection`, `matchEmail` and `stalledAfterDays`, and the credential is `apiKey`. Slack config takes `teamId`, `appId` and `workflowId`, and the credential is `serviceToken`.

| Interface | Find observed outcomes |
| --- | --- |
| REST | `GET /v1/community-actions?provider=slack-workflows&state=failed` then `GET /v1/community-actions/{id}` |
| CLI | `ocmgr actions list --input '{"provider":"tightknit","kind":"milestone_completed"}' --json` then `ocmgr actions show --id <id> --json` |
| CLI, filtered | `ocmgr actions list --input '{"record_type":"member_event","segment":"Champions","team":false,"since":"2026-12-01T00:00:00Z"}' --json` |
| CLI, journeys | `ocmgr automations list --input '{"origin":"tightknit","state":"stalled"}' --json` then `ocmgr actions show --id <id> --json` |
| MCP | Call `list_community_actions` with `{"provider":"all"}`, then `get_community_action` with the returned ID. |

`source`, `team`, `segment`, `organisation` and `actor_tags` narrow the list as they do in `list_activity`. They read the member who holds each record today, so a merge or a split moves its records with it.

Provider observations are workspace-visible to authorized readers. The reporter API cannot create provider-only action kinds. Slack workflow records have a null `member_id`. The normal member erasure rules apply to Tightknit subject links. Action evidence has no age cutoff. These connectors do not store general execution payloads.

## What else is practical for community teams?

### Circle

[Admin API v2](https://api-headless.circle.so/api/admin/v2/swagger.yaml) includes `GET /api/admin/v2/workflows` and `GET /api/admin/v2/workflows/{id}`. We can offer a workflow picker and show status, trigger and ordered actions. The summary's `tasks_count` tracks per-member runs. The `runs_count` field covers bulk or scheduled executions and is zero for automations. A zero there does not mean an automation is broken. The schema contains no general endpoint for task results per member. We should not request any of the workflow modification operations.

[Circle’s task history](https://help.circle.so/p/workflows/workflow-management/view-task-history-of-workflows) is the best investigation surface. A [configured workflow webhook](https://help.circle.so/p/workflows/workflow-setup/configure-automation-workflows-to-send-webhooks) can mark a selected checkpoint. Use a separate authenticated endpoint per agreed checkpoint, validate community and object IDs, and deduplicate retries. Verify the actual callback authentication and identifiers with a test account before using it as independent evidence. The event describes the trigger. A webhook reaching Datum cannot establish that every action completed. Datum's existing Circle live attendance endpoint is specialized and should stay that way.

The [Data API schema](https://app.circle.so/data_api/docs/openapi.yaml) supports reconciliation of outcomes such as tagging a member. Use creation time for the cursor and trigger time for display. It also exposes sensitive chat and visit data that we should leave out. Recommend adding explicit workflow checkpoints, selected membership changes and links back to Circle. Keep workflow run counts out of the member timeline.

### Gradual

[Workflow Builder](https://support.gradual.com/en/articles/13793706-workflow-builder) has a dashboard Activity Log with successes, failures and skipped steps. Admin actions affecting multiple members can be grouped. I found no corresponding public run or step endpoint in [the API catalogue](https://developers.gradual.com/publicApi/) or documented workflow-result event in [outbound webhooks](https://support.gradual.com/en/articles/10071335-outbound-webhooks).

Datum already consumes all four [incremental feeds](https://developers.gradual.com/publicApi/30-API-References/70-Incremental-Sync). They support onboarding, registration, attendance, check-in, cancellation, course enrolment and completion, and certificate issue or revocation. **Milestones & events** reads those records in place, as it does registrations and attendance from Bevy, Luma, Zoom, Meetup and Circle and quiz results from Circle, so nothing is stored or counted twice. Open Gradual for execution diagnosis. Avoid duplicating contributions, exposing full forum webhook bodies or inferring who caused a course completion. An authenticated callback or provider execution reference would be needed for causal attribution.

### Discord

The strongest use case is “Did the onboarding bot grant access?” The [audit log](https://docs.discord.com/developers/resources/audit-log) can identify a role change, affected member and acting bot. It lasts 45 days and needs `VIEW_AUDIT_LOG`, beyond the current bot's read permissions. A future opt-in reader should filter for an explicitly selected bot and role, follow audit IDs, distinguish added and removed roles and discard reasons and unrelated moderator actions. An exact operation reference is still needed to connect that action to a Datum run.

[Scheduled event subscriptions](https://docs.discord.com/developers/events/gateway-events#guild-scheduled-event-user-add) indicate interest. [Webhook execution](https://docs.discord.com/developers/resources/webhook#execute-webhook) with `wait=true` can return a message receipt for an authorized send. [AutoMod events](https://docs.discord.com/developers/events/gateway-events#auto-moderation-action-execution) require broader access and may carry sensitive material. Leave those outside the default scope. No Discord permissions were changed.

### GitHub and Salesforce

[GitHub Actions](https://docs.github.com/en/actions/get-started/understand-github-actions) covers CI/CD and repository automation, including issue and pull-request events. Community cases exist, for example [welcoming first-time contributors](https://github.com/actions/first-interaction). Prefer a selected public response or label change over importing build and deployment logs. [Salesforce Flow](https://trailhead.salesforce.com/content/learn/modules/flow-basics/get-started-with-flows) automates business processes across CRM records and teams. Keep the current contact-save receipt and consider explicitly selected community programme updates later. Neither execution feed is enabled.

### Gainsight Customer Communities

[Gainsight Customer Communities](https://api2-eu-west-1.insided.com/docs/) exposes content, subscriptions, answers, groups, events and gamification. An exact reply ID and question ID can support “answer selected” after checking current state. I found no general workflow execution feed in the six published specifications reviewed. Gainsight CS is separate.

## Other sources and execution history

The entries below are integration opportunities. The new code does not poll these APIs. The best candidates expose a durable execution or object ID that an agent can return at dispatch time.

| Source | What to use and what it would tell a manager |
| --- | --- |
| Teams | [Power Automate run metadata](https://learn.microsoft.com/power-automate/dataverse/cloud-flow-run-metadata) is a promising separate Dataverse integration for applicable flows. Require environment, flow and run IDs and explicit access. Teams chat access alone supplies no such permission. |
| HubSpot | [Workflow history](https://knowledge.hubspot.com/workflows/understand-your-workflow-details-page) can help a human investigate. The [old log events endpoint was retired](https://developers.hubspot.com/changelog/upcoming-sunsets-ftp-folders-and-workflow-log-events). Use a paired callback with an explicit step ID unless a supported execution API is available. |
| [Discourse](https://docs.discourse.org/) | Check topic and post IDs, author and deletion status. A visible reply does not prove a notification was read. |
| [Vanilla](https://success.vanillaforums.com/kb/articles/1966-api-v2-integration-cookbook) | Match discussion or comment ID and actor. Ignore private spaces beyond the connection's approved scope. |
| [Bettermode](https://developers.bettermode.com/docs/guide/webhooks/post-webhooks/) | Post creation, change and removal signals can reconcile an exact returned post. Require a verified webhook and community match. |
| [Flarum](https://docs.flarum.org/rest-api/) | Read a known post or discussion under the authorized identity. Availability of plugin-specific actions varies by installation. |
| [Verint](https://community.telligent.com/community/12/a/developer-training/c/webhooks) | Use a configured content webhook to re-read the exact entity. Event availability depends on installed applications. |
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
2. Prioritize Circle workflow discovery and checkpoints, then selected Gradual member outcomes and Discord bot role changes. Keep member outcomes visibly separate from agent attribution.
3. Reconcile asynchronously in bounded pages with per-connection rate limits, idempotency, deletion handling and a backfill boundary. Recheck access on read and stop when disconnected. Each new connector requires its own credentials and uses the existing source worker.
4. Plan database storage for member actions, links, evidence and their indexes for the life of the community. Estimate growth from daily action count times measured bytes per action including indexes, plus backups and replicas. Measure actual sizes with PostgreSQL relation statistics after a representative import. Erasure removes the member association. Contributions and their analytics stay unchanged. Detailed Datum dispatch, run and step records still expire after 14 days. Imported Slack step statuses are action evidence and have no age cutoff.
5. The added receipt checks use existing responses, a nullable delivery field, indexed lookups and the existing worker. The two source readers use bounded pages, five minutes of overlap and a durable watermark. A Tightknit page reads up to 50 records and verifies the key. Slack reads up to 100 entries. At idle the 15-minute schedule makes about 192 Tightknit or 96 Slack requests per connection per day, and about 770 for a Tightknit source that follows journeys, excluding retries and verification. No new service is required. Monitor worker lag, page latency, database growth and write throughput before increasing volume. A future historical sync would add provider traffic and worker load and needs a separate budget.
