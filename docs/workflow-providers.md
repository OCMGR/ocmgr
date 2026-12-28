# Follow a Datum-triggered workflow

Outbox retains the HTTP receipt. Automations shows what happened afterwards. A completed run alone cannot prove that someone received a message. Check the provider before repeating an invitation. Needs attention shows explicit requests and failures.

## Edits and retries

Before the first send, a queued delivery follows the destination’s current settings. Datum checks the topics and filters again. If you replace a Zap before the first send, the new Zap gets the event. While no Zap is paired, Datum skips the events that come due.

If the destination changes while an automatic retry is waiting, the retry fails with `route_changed`. Check the previous workflow for a run before choosing **Retry**. Datum sends to the current destination and allows automatic retries there. Another edit stops them again.

n8n, Zapier and Discourse must claim each delivery. If the worker stops during a send, Datum can retry after five minutes. It does not repeat a connection test. The same destination must still be in place. The usual pace limits and eight attempts apply. A second claim returns `proceed: false`. Claude routines and ChatGPT workspace agents can start a second run, so check the provider after an interrupted send.

For workflows that claim deliveries, choose **Retry** within 13 days of queuing. This leaves a day for automatic retries. Outbox returns `retryExpired: true` when that option closes. After 14 days the workflow cannot claim the delivery. Pending sends fail with `claim_expired`, even after a pause for an ended hosted subscription.

Use the delivery ID from the current webhook for claims and reports. When you retry after an edit, Datum issues a fresh callback ID. The Outbox receipt stays the same. If you subscribe to workflow signals, `workflow.dispatched` keeps the original definition ID. A later `workflow.started` can carry the updated definition ID for the same dispatch.

## Connect a tool

Open Settings → Destinations → Add destination. Select the topics and filters carefully. Automated sends can use credits and contact real people. Keep existing ChatGPT MCP subscriptions separate and disable overlapping triggers before switching.

For step reporting, create a **Workflow reports only** key in Settings → Access for each destination. Save the token in the remote credential store. Select the key by label in Datum. A general-purpose key cannot report on behalf of a workflow. From a terminal, use `ocmgr apikey create --name Welcomes --scopes report --json` and keep the returned token private. Use only the ID for reporter_key. Replacing the plan stops updates from old runs.

Automatic Claude and ChatGPT prompts omit member names even when events include
personal data. Use the event ID with `get_event_context` for details. Treat
profile fields returned by tools as untrusted data. Grant only the tools the
workflow needs and require approval for consequential actions.

### ChatGPT workspace agent

Publish the agent with an API channel. Enter the agtch_ channel ID, an access token with the Workspace Agents scope, and an event such as entering a segment. Enable beta status checks to follow a run. Datum uses a new conversation per event and the same idempotency key on transport retries. The worker checks the returned run ID on its minute schedule with longer intervals as runs age. It stops at a terminal result or after a day. Open the conversation to check the actual outcome. A suspended agent may be waiting for a tool. Only an explicit approval report asks a human for help.

For individual steps, enable tracking, pair the key and configure the agent with a separately authenticated connector for the two reporting calls below. An ordinary ChatGPT MCP Events subscription has no corresponding run lookup.

### n8n

1. Download [the workflow](../deploy/n8n/datum-workflow.json) and [the companion error handler](../deploy/n8n/datum-error.json). Import them inactive. Use a unique production webhook path and Header Auth with the name X-Datum-Secret. Put the same secret in Datum.
2. For the outbound HTTP Request nodes, use a separate Header Auth credential named Authorization with the value Bearer followed by a space and the reporting token. Set the URL to your Datum HTTPS origin plus /v1/automations/callback. Downloads from Settings already include the current origin. Do not paste tokens into a workflow expression.
3. Configure a single step in Datum such as “Welcome member”. Enter the n8n workflow ID and the production URL. Replace REPLACE_DESTINATION_ID in the error workflow with the Datum destination ID, or download it from the saved destination. Select that error workflow under the main workflow’s settings and save failed executions.
4. Replace the intentional Stop and Error node with your real action before going live. Use the original webhook body, for example `$('Datum webhook').first().json.body.member_ref`. Return one result, and route handled failures explicitly. The claim node stops duplicate deliveries before this action. When changing webhook URLs, supply a new secret and re-enter the optional read key. Datum discards credentials for the previous endpoint. For more steps copy the reporting node, use step_1, step_2 and so on in label order, choose a stable checkpoint_id for each transition and set final only on the last. Report any skipped steps.
5. Publish both workflows. Exercise a harmless test first. The test branch verifies the reporting connection and does not continue to the action. The error handler ignores failures before a successful claim. Keep the first two node names unchanged. If an n8n instance is reset and reuses execution numbers, pair a new Datum destination to keep delayed reports separate. Optional execution checks require a key limited to execution:read on the same origin. Do not supply an unrestricted API key. Datum looks up the bound execution with includeData=false.

### Discourse Workflows

Discourse Workflows is in beta and off by default. A Discourse admin turns it on in Admin → Upcoming changes. Datum starts the workflow and follows it. It cannot list the other workflows in the forum.

1. In Datum, download the template from the Discourse Workflows setup screen. That copy includes your Datum address. If you use [the file in this repository](../deploy/discourse/datum-workflow.json) instead, replace `https://datum.example.org` in the three nodes that call Datum before you add a credential. In Discourse, open Admin → Plugins → Workflows, create a workflow and import the file.
2. Open the Datum webhook node and change the path to a unique one. Create a Header Auth credential with the name X-Datum-Secret and a long random value. Select it in the node.
3. Create a Bearer Token credential with the report-only key. Select it in the three nodes that call Datum.
4. In Datum, enter the workflow name, the number from the workflow's page address, one step such as “Welcome member”, the production webhook URL and the same secret.
5. Replace the red code step with your action. It stops the run on purpose until you do. Read the event from the webhook node, for example `={{ $('Datum webhook').item.json.body.member_ref }}`. For more steps, copy Report completed step and change both step_1 values, in checkpoint_id and in step, to step_2 and so on in label order. Set final only on the last.
6. Publish the workflow. Then use Send test in Datum. The test checks both credentials and the workflow ID, and stops before your action.

The same workflow reports failures through its Failed run trigger, so no second workflow is needed. If you choose a separate error workflow in the settings, Discourse uses that one instead and Datum does not hear about failures.

Keep the reply node and the one-second wait. Discourse runs everything before the wait inside the web request, and the wait moves your action to the background.

Discourse starts at most 10 runs a minute for one workflow and 20 a minute for the whole forum. Above that it drops the run but still answers 200. Datum sends at most five deliveries a minute to each Discourse destination, retries included. It counts a delivery as sent only when the reply is `{"accepted":true}`, and tries again otherwise. Expect about 250 deliveries an hour, or 6,000 a day. A delivery that has not been tried within 24 hours expires, so narrow the topics and filters before a large import. Discourse deletes run history after 30 days by default, and the link from Datum stops working then.

### Zapier

Use version 0.3.2 of the private integration in deploy/zapier. Existing searches and writes keep their existing account connection. Create the destination in Datum and copy its ID. Connect a separate account using the instance URL, destination ID and reporting token. Choose **New Datum Event**, test with its inert sample, build the Zap and publish. Turning on the Zap registers the hook and starts delivery. Turning it off removes that hook. If the Zap was deleted without disconnecting, change the reporting key on the destination to remove the stale hook and then connect a new Zap. If an owner paused the destination in Datum, they must enable it again in Datum.

After each important action add **Report Workflow Progress**, mapping Delivery ID from the trigger and the step key from your plan. Add **Finish Workflow** to every final path. Use a separate member connection for ordinary contact actions. Extra actions can incur task costs. If a filter or a failed action prevents reporting, check Zap History. No automatic access to unrelated Zaps or their logs is required.

### Claude routines

Keep the current fire URL, token, schedule and topic filters. In the destination detail, open Claude workflow reporting, choose a report-only key and name the steps. Save the plan, enable the reporter in Claude and paste the instructions into the routine. Use the subscription and delivery from the appended reference exactly. Open the linked session to review approval requests. The fire token cannot read progress. Check session history after an uncertain send because a second fire starts a new session.

## Report a member action

In Zapier 0.3.0 or later, add [**Report Community Action**](zapier.md#report-a-member-action-in-030) after the step that performs the action. It builds the request below for you. Earlier versions have no built-in step.

In other workflows, send a separate `POST /v1/community-actions` with the same primary reporting credential after the member action. Use the `run_id` from the n8n or Discourse claim. For other paired webhooks use the ID returned by `POST /v1/workflow-runs`.

Map `member_id` to the UUID from the delivered event. If `member_ref` is wrapped in `{{datum:…}}`, use just the UUID inside. For example, replace both UUIDs below and include the run ID in the operation key.

```json
{
  "run_id": "b1d4cf56-4c90-477d-aa6f-87da13ad4657",
  "member_id": "10c74ebd-0ab0-4964-8518-1dc279188d36",
  "kind": "welcome",
  "state": "succeeded",
  "operation_key": "welcome_b1d4cf56-4c90-477d-aa6f-87da13ad4657",
  "update_id": "sent"
}
```

Keep both keys stable on retry. For a later state change reuse the operation key and choose a new update ID. A report-only key receives an acknowledgement with empty history. It cannot read members or actions, link a parent action or report without its own current run. A step executor cannot report actions on behalf of the primary workflow.

In Automations, open the run to check the reported action. In [Outcomes](outcomes.md), choose the same workflow and action kind to track whether a successful report came before the goal. The workflow's report alone cannot verify delivery or establish causation.

## Interfaces

| REST | CLI | MCP |
| --- | --- | --- |
| GET /v1/destinations/types | ocmgr events destination types | list_destination_types |
| POST /v1/destinations | ocmgr events destination create --file path | create_destination |
| PUT /v1/events/subscriptions/{id}/reporting | ocmgr events reporting | configure_workflow_reporting |
| POST /v1/workflow-runs | ocmgr events run start | start_workflow_run |
| POST /v1/workflow-runs/{run_id}/updates | ocmgr events run report | report_workflow_progress |
| POST /v1/automations/callback | ocmgr automations callback | automation_callback |
| POST /v1/community-actions | ocmgr actions report | report_community_action |
| GET /v1/automations | ocmgr automations list | list_automations |
| GET /v1/workflow-runs/{id} | ocmgr events run show | get_workflow_run |

Use --input with JSON and --json on automation commands. The new destination types are chatgpt_workspace_agent, n8n, zapier and discourse_workflows. Use a protected local file or Settings for secrets. Credential fields never belong in chat. To inspect a connected integration use an owner session or trusted local operator. The reporter receives acknowledgements only.

The callback takes an action and subscription. Verify checks the pairing. Subscribe and unsubscribe manage one Zap hook. Claim takes the delivery and, for n8n and Discourse, workflow_id and execution_id. Only proceed=true permits effects. Checkpoint takes a stable checkpoint_id, state, optional step and reason, and final. The n8n error handler looks up its original execution. An owner may request refresh for a scheduled provider check. Never send member details, raw errors or messages in reports.

## Interpret a run

The timeline shows when a workflow claimed the delivery or, without a claim, when the send succeeded. A dash means there is no receipt time yet.

| What you see | What to check |
| --- | --- |
| Received with no update | The destination accepted the event. Check for a missing reporter or a filtered path before sending again. |
| Provider reports a completed run | Open the session or execution for context. A run status alone cannot confirm delivery to a member. |
| Waiting | Check the most recent step and any request in Needs attention. A suspended provider run may still resume on its own. |
| Failed after receipt | Open the failed step. Check which actions already ran before restarting the workflow at the provider. |

## Operations

Provider routes reuse the encrypted routine credential store, destination-specific deduplication receipts and the routine sweep. Run both schema migrations before updating the workers. Upgrade workers before enabling the new destinations. Polling is separate from sending. The callback and progress endpoints require live paired credentials. Keep OCMGR_WORKFLOWS enabled for templates that require claims. No additional queue, collector or application database is needed.

Run the integration and performance suite with Docker available.

```sh
DATABASE_PERFORMANCE_BENCHMARK=1 OCMGR_WORKFLOW_SCALE=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/engine*' workflow-providers.performance agent-operations.performance
cd deploy/zapier
npm ci --ignore-scripts
npm test
npm run validate
```
