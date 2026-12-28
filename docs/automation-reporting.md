# Following work after a delivery

Start in **Outbox** to check that Datum sent the right event. Choose **Trigger history** to trace one change to all visible destinations. Expand **Delivery attempts** inside a receipt for retries. A delivery count is a lower bound while history is incomplete.

Use **Automations → Runs** to see what happened next. Filter by origin, workflow, executor, date or status. **No update yet** means delivery was accepted and no execution has been reported. Check the agent before repeating a welcome. A successful execution alone cannot tell you whether a member received anything.

* **Agent actions** shows interventions such as invitations. A provider receipt confirms only the specific action it matches.
* **Activity → Milestones & events** shows observations such as a registration. Member History also shows these alongside contributions and reported outreach.
* **Home → Needs attention** opens when you have work to review. Claim an issue, leave a note, or follow the decision link. For source failures open the source and use its existing repair controls. A verified credential can still be waiting for a successful sync. Resolved work and notification preferences remain accessible through your account.

Before contacting a member, check `list_member_timeline`. Everyone in the workspace can see when a teammate or agent reported an invitation, thanks, welcome, resource or contact as attempted, succeeded or unknown. Missing history cannot rule out prior contact.

A limited entry hides the reporter, parent action and workflow run. Only the reporting agent, the person who connected it in the web app, workspace owners in the web app and the terminal operator can see details. When the run subscription expires, the reporter also sees a limited entry. Plans, internal work and failed or declined actions stay private. Live demo visitors cannot see each other’s reports.

See [provider evidence](outbox-provider-evidence.md) for collection and retention details.

## Enable one agent

Reporting is available by default. An administrator can turn off workflow reporting with `OCMGR_WORKFLOWS=off`. Source issues still work. Use `configure_workflow_reporting` on an existing subscription. For example, supply the actual subscription ID in this plan.

```json
{
  "id": "sub_example",
  "enabled": true,
  "plan": {
    "name": "Welcome new contributors",
    "agent": "OpenClaw",
    "steps": [
      {"key": "execution", "label": "Prepare welcome"},
      {"key": "announcement", "label": "Announce in chat", "optional": true}
    ]
  }
}
```

The same plan works through `ocmgr events reporting --input '…' --json` and `PUT /v1/events/subscriptions/{id}/reporting` with the ID in the path. Use `Hermes` for a Hermes subscription. Omit the announcement step if the route cannot confirm announcements.

1. Read the opted-in envelope’s `data.reporting`. Check the configured subscription and match `delivery` to the complete envelope `eventId`. The inner `data.event_id` can be shared by several destinations.
2. Use the same authorised subscription identity to call `start_workflow_run` with `subscription` and `delivery`. Persist the returned run ID. Redelivery reuses the same execution key.
3. Call `report_workflow_progress` with that ID. Increment the sequence for each change. Reuse the identical update ID and content on retry. Report only observed states for the agreed step keys.

```json
{
  "run_id": "018f0000-0000-7000-8000-000000000101",
  "update_id": "approval_1",
  "sequence": 1,
  "state": "waiting",
  "steps": [{"key": "execution", "state": "waiting", "reason": "approval_required"}]
}
```

Settle the same step when the decision arrives. Report timeout on expiry. Keep message text, prompts and credentials out of reports. For Claude routines an owner supplies the `cr_` destination and pairs a dedicated empty-scope API key by ID in `plan.webhook_key`. Use a separately authenticated reporting connector. Manual and scheduled fires include a per-send reference. A session link opens Claude for authorised users. If the result is uncertain, inspect the routine history before firing again.

## Install a host reporter

The [Hermes and OpenClaw plugins](../plugins/README.md) observe the host for you.
Use the Hermes plugin with a single `execution` step. OpenClaw can also track `announcement`.
Use the step label **Run agent**. A completed turn alone cannot confirm a welcome message.

OpenClaw and Hermes can also report where a run can be opened, as `host_run` in `start_workflow_run`.
OpenClaw sends the gateway's public address, the job ID and the run ID. Hermes sends the Webapp's public address and the session ID.
Datum builds the link from these parts. No link appears until an owner allows the address.
Signed-in owners can choose **Allow links** on the receipt or the run, or use `POST /v1/workflow-runs/{id}/link` with their session.
Local operators can use `ocmgr events run link`. Both stdio and hosted MCP refuse `decide_run_link`, even with admin access.
The decision covers every run for that host at that exact address, from any connection in the workspace, until an owner changes it. It is audited.
Hermes and OpenClaw need separate approval even if they share an address.
Owners can list and change decisions at any time, even after the runs expire, in **Settings → Access → Run links**. They can also use `GET /v1/run-link-addresses` and `PATCH /v1/run-link-addresses/{id}`, or `ocmgr events run addresses` and `ocmgr events run address`.
MCP refuses `list_run_link_addresses` and `update_run_link_address` as well.
Datum ignores malformed `host_run` metadata and still records an otherwise valid report.

## Write a custom reporter

[The adapter](../scripts/agent-reporting.mjs) runs inside a trusted plugin. It has no network listener. Only enable it where the host can persist an exact mapping between an incoming delivery and a local execution. Choose one reporter for each workflow. The adapter and explicit agent calls should not compete for the same execution.

* Call `bindEvent(data.reporting, incoming, configuredSubscription)` at intake and save the returned binding with the job. For Hermes pass `agent, route, messageId, session, turn`. For OpenClaw pass `agent, source, eventId, job, run`. Use the original event reference. Discard unmatched observations.
* Supply authenticated functions `start` and `report` to `localReporter` for the two tools above, plus a `transient(error)` predicate. Only retry temporary errors. The adapter holds up to 32 pending updates in memory and retries twice. Keep the binding and sequence in the host’s durable job state to resume after restart.
* Call the resulting function with the saved binding and a normalized observation containing those same identity fields, a positive sequence and a result. Supported results include started, completed, skipped, failed and interrupted. Hermes also supports approval, clarification, denied and expired. For a completed OpenClaw job, send the announcement result separately as accepted, failed or silent. Missing evidence leaves the job waiting for a report. Send a later receipt using a new sequence.
* Use trusted in-process events or verify the host’s signature and reject stale notifications before normalization. Never forward arbitrary inbound JSON. If the host cannot provide this binding, use explicit agent reporting.

Inspect results with `GET /v1/automations`, `ocmgr automations list --input '{"origin":"datum"}' --json` or `list_automations`. Run the adapter checks with `node --test scripts/agent-reporting.test.mjs`.
