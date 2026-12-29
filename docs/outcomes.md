# Outcomes and scoped webhooks

An outcome starts on new evidence. Choose a first contribution, a specific activity, a milestone, a segment entry, an unanswered question alert or a reported workflow start. Choose an optional audience of tags and segments. The worker measures a later contribution, specific activity, milestone, new segment membership, reply to someone else’s question or team reply on the original thread. Changing membership does not remove an existing case. Your team and bots never start one by contributing or by entering a segment.

Use `ocmgr outcomes list --json` to find milestone kinds and their sources. Set `start` or `goal` to `milestone` and give the kind in `startMilestone` or `goalMilestone`. To narrow it to one source, set `startSource` or `source`. Use `tightknit` for Tightknit. A quiz attempt counts towards `quiz_taken` whatever the result. Only a confirmed pass counts towards `quiz_passed`.

For `journey_completed` or `milestone_completed`, choose a journey ID from `journeys` in the list with `startJourney` or `goalJourney`. Leave it out to count any journey. For a milestone within that journey, set `startStep` or `goalStep` to a step ID. A goal specific to one provider needs a read from that provider after the deadline before it can count as missed.

For a missed contribution or activity, each live activity source where the member has an account must sync after the deadline. Slack exports match live Slack connections unless both workspace IDs are known and differ. With no matching account, one live activity source must sync after the deadline and none can have an error. A named goal source requires a sync on every live activity connection of that kind, or a newer import if it has only files. Team replies depend on the question’s own connection.

Imports and polls must finish. For webhook-only pieces, confirming the subscription counts. Avatar updates, disabled polls, replays and webhooks queued for over an hour don’t count. When Slack leaves message history to events, only a fresh event counts. A case waits for the relevant active sources to process verified deliveries received by the deadline and activity held at the usage limit.

Pausing or archiving stops enrolment. Pending entries still finish, and all results are kept. Resuming tracks new starts from that moment, and does not enrol what happened in between. A change to the definition starts a new cohort, and a previous version remains available when it has entries. The percentage is met / (met + missed) among cases started in the selected period. A positive observation remains provisional until the deadline. Cases with incomplete coverage, exclusions and pending windows stay out of the percentage. A reported action is separate evidence. It does not establish causality. An alert and a human reply are different facts.

## Interfaces

Use `ocmgr outcomes list` to discover available IDs and types. Preview and save accept `--input` with JSON. To track a return after a first contribution, save a definition like this.

```json
{
  "request_key": "return-v1",
  "name": "First-time contributors returning",
  "state": "active",
  "definition": {"start": "first", "goal": "contribution", "hours": 336}
}
```

For a preview send only the definition wrapper. Edits require the plan ID, current revision and a fresh request key. Use `ocmgr outcomes report --id <uuid>` for the first page and `--cursor` for subsequent pages. The default reporting period is 60 days.

| CLI after ocmgr | MCP | REST |
| --- | --- | --- |
| outcomes list | list_outcomes | GET /v1/outcomes |
| outcomes preview | preview_outcome | POST /v1/outcomes/preview |
| outcomes save | save_outcome | POST /v1/outcomes |
| outcomes report | get_outcome_report | GET /v1/outcomes/{id} |
| webhooks list | list_signal_webhooks | GET /v1/signal-webhooks |
| webhooks create | create_signal_webhook | POST /v1/signal-webhooks |
| webhooks manage | manage_signal_webhook | POST /v1/signal-webhooks/manage |

## Comparing groups

By default an outcome tracks everyone who qualifies and compares periods. To test an action, give the outcome two to four groups. Each group gets one workflow or no action. Datum puts each person who qualifies in one group at random, with an even split, and starts that group’s workflow for them. A person stays in the same group for the life of the outcome.

A group can use any enabled Claude routine, ChatGPT workspace agent, n8n, Zapier or Discourse workflow in Destinations. `starts` in `ocmgr outcomes list` gives their IDs. Groups need a first contribution, activity, milestone or segment start, and count each person once. Only administrators can see an outcome with groups.

1. Preview the definition with its `groups`. `forecast.sizes` gives the people and days needed for each size of change. The size uses 80% power and 95% confidence, shared between every pair of groups. With fewer than ten finished matches it assumes that half succeed.
2. Look at `forecast.clashes`. It names each workflow that its own events would also start, for every group. Remove that event from the workflow in Destinations.
3. Save the definition with `change` and the matching `people`.

```json
{
  "request_key": "welcome-test-v1",
  "name": "Welcome for first-time contributors",
  "state": "active",
  "definition": {
    "start": "first",
    "goal": "contribution",
    "hours": 720,
    "groups": [{}, {"workflow": "cr_your_workflow"}],
    "change": 20,
    "people": 186
  }
}
```

`test` in the report holds the result. Its status stays `collecting` until the planned number of people finish. Datum uses those first results for the verdict and keeps it once reached. A group wins when its result is clearly above every other group. Rates count everyone in a group, even when its workflow did not reach them. Results from the last day can wait while sources confirm the misses.

The result leaves out people already in the target segment, people whose accounts were merged across groups or into another profile, and people whose sources could not be checked. Once somebody joins, the definition is fixed. Pause the outcome to stop the test. To end it and use one workflow for everyone, save a single group without `change` and `people`. Datum does not start the same workflow twice for one person.

Datum queues each start with the entry, and `routine.sweep` delivers it within a minute with the usual retries. A Claude routine accepts 30 runs an hour. The run has the trigger `outcome.started` and the ID `outcome_` followed by the entry ID. After a member is erased, Datum does not send a queued start and deletes the workflow history. The delivery record keeps only the member ID until it expires after 30 days.

## Reporting a test in another tool

An Amplitude, Mixpanel, PostHog or Segment sink can send tests itself. Turn on **Send Outcomes test groups and results** in the sink, or set `outcome_tests`. It uses the same user IDs as the sink's activities, so the tool can compare your other events between groups. `mark_outcome_sink_due` marks an entry when somebody joins or their result changes, and `sync.sweep` turns marks into deliveries (`packages/engine/src/sinks/analytics-tests.ts`).

If a result changes and changes back within a minute, Datum sends nothing. Run a backfill if the sink was paused or could not read its filter.

For other tools, use an analytics webhook. Choose `outcome.enrolled`, `outcome.evaluated` and `outcome.revised`. A workflow filter does not apply to outcome topics.

Each outcome event has `case_id`, `plan_id`, `revision`, `outcome_name`, `state`, `eligible_at` and `as_of`. When the person is in a test group, Datum also sends these properties.

| Property | Value |
| --- | --- |
| `experiment_id` | The outcome and its version. A new version is a new experiment |
| `experiment_name` | The name of the outcome. It can change |
| `variation_id` | `A`, `B`, `C` or `D`, in the order of `groups`. Use this to compare |
| `variation_name` | The group's workflow, or `No action`. It can change |
| `variation_workflow_id` | The ID of the group's workflow. Absent for no action |

An event without `variation_id` is not part of a test. This includes people already in the target segment and everyone who joins after one workflow is used for all.

When an outcome starts a workflow, `workflow.dispatched`, `workflow.started`, `workflow.subject_linked` and `workflow.finished` carry the same group properties. They also include `case_id`, `plan_id`, `revision` and `outcome_name`. They omit `eligible_at`.

Datum sends the outcome and workflow names to the receiver. Keep personal details out of those names. A test delivery uses the webhook's first topic. Put an outcome topic first to get example values.

Use a workflow or function to map the webhook data to your tool.

| Tool | Event for `outcome.enrolled` | Experiment | Group |
| --- | --- | --- | --- |
| Amplitude | `$exposure` | `flag_key` from `plan_id`, `experiment_key` from `experiment_id` | `variant` from `variation_id` |
| Mixpanel | `$experiment_started` | `Experiment name` from `experiment_id` | `Variant name` from `variation_id` |
| PostHog | An event of your choice | The key in `$feature/<key>` | The value of `$feature/<key>`, from `variation_id` |
| Segment | `Experiment Viewed` | `experiment_id`, `experiment_name` | `variation_id`, `variation_name` |

1. Use `subject_ref` as the user ID to join events from the same webhook. It does not match another webhook's references or an analytics destination's user IDs.
2. Send an exposure only when `variation_id` is present. Use `eligible_at` as its time. Use `event_id` only to remove repeated deliveries.
3. For Amplitude, convert `eligible_at` to milliseconds since 1970. Put `event_id` in `insert_id`.
4. In PostHog, match the experiment's flag key and variant keys to the values you send. Name the variants `A`, `B` and so on. Without a variant called `control`, PostHog compares against the first variant.

For results, process both `outcome.evaluated` and `outcome.revised`. First keep the event with the latest `as_of` for each `case_id`. Then count its state. Count `met` as a success and `missed` as a miss. A state of `pending`, `incomplete` or `excluded` removes any earlier result for that entry.

A tool that only adds events cannot take back an earlier result. Correct it in the tool, or hold each result for a while before you send it.

The figures in the tool can differ from the report. Datum leaves out people whose accounts were merged into another profile or across groups, and reads its verdict from the first `people` finished entries.

## Reading and reusing a trend

Open an outcome and select a period and version. The candidate includes entries started in that rolling period. The baseline uses the preceding period of equal length, shifted forward on the deadline axis. The two headline rates compare completed windows at the same elapsed time. The baseline line can continue past today because those later results are already known for the earlier group. A success counts at its deadline, but a miss can wait up to a day for a source run to confirm it. Both rates leave out that recent stretch, and the page shows how many results it holds. The original `previous` total still covers the whole earlier period. People filters and pagination affect only the entry list.

For plans with one entry per member, the difference uses a pointwise 95% Newcombe interval. An interval containing zero leaves the difference inconclusive. Repeated looks increase the chance of a false positive. This is an observational comparison and cannot establish that an action caused a change.

The dashed line and 95% prediction band forecast the current cohort as pending windows close. New entrants are outside this forecast. It assumes independent outcomes at a stable rate. The model uses a beta-binomial distribution with a Jeffreys prior. Above 2,000 pending entries it uses a normal approximation only with at least ten successes and ten misses. The side panel reconstructs earlier estimates for the same final cohort size. Uncertainty typically shrinks as cases resolve. A changing mix of members can move or widen the range. Results left out while sources catch up count as pending in the forecast. Overdue pending cases suppress the forecast. Question and repeat-entry plans show descriptive comparisons only.

Choose **Save to Reports** or **Pin to Home**. Opening the page alone creates nothing. A saved chart reruns for the same plan version and rolling period. A workflow plan still requires administrator access at run time. The shared report title for these plans omits the private plan name.

For a dashboard, find the saved report with `list_reports` and call `run_report` with `format: "vega"`. Use the named rows, spec and theme config. The `outcome` field provides the summary and intervals as fractions. A direct `get_outcome_report` also returns the trend. To save one with `create_report`, pass `trend.source` unchanged as `sql`, `trend.chart` as `chart`, and parameters 1, 2 and 3 as the plan UUID, revision and rolling days. This fixed source is available only in Reports. It never grants analyst queries access to the underlying case table.

Build the web app and install Playwright Chromium to check the end-to-end flow. Run `OCMGR_REQUIRE_DOCKER=1 OCMGR_OUTCOME_CHART_LIVE=1 pnpm exec vitest run apps/api/test/outcome-trend.test.ts` to exercise the results, pin and report views with a disposable database.

## Delivery and operations

Tracking works without Outpost, and so do the workflows that groups start. For webhooks, configure Outpost with the TOPICS in deploy/docker-compose.yml. Update existing installations before enabling a subscription. No new environment credentials are required. Each hook gets a dedicated Outpost tenant. Native wildcard subscriptions and the workspace portal cannot subscribe to the additional private topics.

An administrator creates an HTTPS endpoint with a name, explicit topics and optional filters. Keep workspace issue topics separate from analytics. Supply a unique request_key to prevent duplicate setup on replay. Save the signing secret once, verify signatures at your endpoint, send a test and wait for a receipt before enabling delivery. Ignore test payloads for business decisions. Deduplicate by event_id. Correlate issues by workspace_id and item_id, check episode and revision, and ignore stale updates. Member references are scoped to a single destination. Subscribe to subject.erased to remove local state.

The separate events.outcomes job runs every minute. It rotates workspaces and processes up to ten rounds of 200 due cases and 100 webhook jobs per workspace, with six concurrent deliveries and a 45-second budget for starting batches. It evaluates at the deadline and revisits missing results after one and seven days. Plan definitions and case evidence are durable. Erasure de-identifies cases and clears queued personal payloads. The Outbox sweeper expires scoped delivery records after 14 days. Requests, comments, original provider payloads and message content stay out of shared issue notifications.

## Checking the audience

Datum checks each tag and segment at the time of the starting event, including when that event arrives late. For example, someone who was a Champion when they posted still qualifies after their tag is removed. Adding the tag afterwards does not qualify an earlier post. The same rule applies when excluding members or checking whether they were already in a target segment.

Preview checks the last 60 days, up to 5,000 matches. It uses recorded segment membership periods and tag assignments. For older dates it can also use retained tag changes from the previous 90 days, up to 10,000 changes per workspace. When the evidence cannot settle a condition, the preview tells you how many matches it left out. A missing record before tag history began cannot prove that a member lacked a tag. For activity starts, Datum uses recorded account moves to check the profile that held the account when the activity occurred. A legacy merge without recorded account moves cannot be reconstructed this way. Current community settings and linked accounts still determine whose activities are visible.

Tracking starts when you activate a plan. Previewing a definition and importing old activities do not enroll past matches. A workflow start needs a direct link to a member. Missing run reports do not imply a failure.

## Keeping external member history in sync

On the same analytics webhook as your activity or outcome events, choose `member.merged`, `member.split` and `subject.erased`. References differ between destinations. Keep each original event and its references so that later corrections can change your reporting without rewriting the source.

1. Deduplicate by `event_id`. Store graph changes by `graph_revision` per webhook. Apply them in ascending order and recalculate affected mappings if a delayed change arrives. A revision can be missing after erasure, cancellation or delivery expiry. Check gaps in Outbox and keep processing newer changes. Retries keep the same revision.
2. On `member.merged`, treat every entry in `merged_subject_refs` as an alias of the surviving `subject_ref`.
3. On `member.split`, `subject_ref` is the original profile. Use `moves` to assign each `identity_ref` to its new `subject_ref`. Apply these moves to past and delayed events with that account reference. Activity events, activity-backed cases and directly activity-linked workflow events can carry it. Keep member-only facts such as tags on the original subject. Never distribute them across `new_subject_refs` by guesswork.
4. On `subject.erased`, remove the subject’s data and mappings from your own store.

Changes are sent from activation onwards. Enabling a webhook does not export earlier events. A disabled webhook misses changes while disabled. Operational webhooks remain limited to shared issues.

## Live regression check

Build `@ocmgr/web` and the repository Outpost image first. With Docker and Playwright Chromium installed, run `OCMGR_REQUIRE_DOCKER=1 OCMGR_OUTCOMES_LIVE=1 pnpm exec vitest run apps/api/test/outcomes-live.test.ts`. This uses a disposable database, a private HTTPS receiver and synthetic members. It verifies signatures, receipt status, audience changes, identity corrections and the desktop and mobile views.
