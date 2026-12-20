# Outcomes and scoped webhooks

An outcome starts on new evidence. Choose a first contribution, a specific activity, a segment entry, an unanswered question alert or a reported workflow start. Choose an optional audience of tags and segments. The worker measures a later contribution, specific activity, new segment membership, reply to someone else’s question or team reply on the original thread. Changing membership does not remove an existing case.

Pausing stops enrolment. A change to the definition starts a new cohort, and a previous version remains available when it has entries. The percentage is met / (met + missed) among cases started in the selected period. A positive observation remains provisional until the deadline. Cases with incomplete coverage, exclusions and pending windows stay out of the percentage. A reported action is separate evidence. It does not establish causality. An alert and a human reply are different facts.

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

## Delivery and operations

Tracking works without Outpost. For webhooks, configure Outpost with the TOPICS in deploy/docker-compose.yml. Update existing installations before enabling a subscription. No new environment credentials are required. Each hook gets a dedicated Outpost tenant. Native wildcard subscriptions and the workspace portal cannot subscribe to the additional private topics.

An administrator creates an HTTPS endpoint with a name, explicit topics and optional filters. Keep workspace issue topics separate from analytics. Supply a unique request_key to prevent duplicate setup on replay. Save the signing secret once, verify signatures at your endpoint, send a test and wait for a receipt before enabling delivery. Ignore test payloads for business decisions. Deduplicate by event_id. Correlate issues by workspace_id and item_id, check episode and revision, and ignore stale updates. Member references are scoped to a single destination. Subscribe to subject.erased to remove local state.

The separate events.outcomes job runs every minute. It rotates workspaces and processes up to ten rounds of 200 due cases and 100 webhook jobs per workspace, with six concurrent deliveries and a 45-second budget for starting batches. It evaluates at the deadline and revisits missing results after one and seven days. Plan definitions and case evidence are durable. Erasure de-identifies cases and clears queued personal payloads. The Outbox sweeper expires scoped delivery records after 14 days. Requests, comments, original provider payloads and message content stay out of shared issue notifications.

## Boundaries

Only directly attributable runs can start a member case. Missing run reports do not imply a failure. Starting eligibility uses the membership available when Datum processes a live match. Historical imports do not create activity cases. An activity preview samples recent records and cannot establish historical tag membership. A subscription is prospective. There is no external bootstrap or merge/split reconciliation feed in this version.
