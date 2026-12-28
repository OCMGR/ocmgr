# Report agent runs to Datum

These preview plugins report what the host can observe after a Datum MCP event.
Install only the plugin for your host. Review the code first. Both plugins run with host privileges.

| Host | What appears in Automations | What can stay unknown |
| --- | --- | --- |
| Hermes | Running, waiting for approval or clarification, resumed, completed, interrupted or failed | Whether an external action succeeded |
| OpenClaw | Execution result after the job finishes, plus an optional announcement result | A missing receipt, an unconfirmed announcement or whether anyone read it |

## Prepare one test workflow

Use a Datum version that lists `reporting_host` in the input for `start_workflow_run`.
The plugins also need `host_run` in that input if your OpenClaw or Hermes has a public address set.
Datum checks the host and configured steps before recording the run and its update in one transaction.
Keep custom steps and delegated executors on explicit reporting.

1. Use an existing **MCP Events** subscription for a harmless test such as drafting a welcome. Copy its full `sub_…` ID from Datum.
2. Use the subscription's authorized connection to call [configure_workflow_reporting](../docs/automation-reporting.md#enable-one-agent). The connection needs read and write access.
3. Replace the example ID. Use this input for Hermes.

```json
{
  "id": "sub_example",
  "enabled": true,
  "plan": {
    "name": "Draft a welcome",
    "agent": "Hermes",
    "steps": [{"key":"execution","label":"Run agent"}]
  }
}
```

For OpenClaw, change `agent` to `OpenClaw`. If the job announces its result, append
`{"key":"announcement","label":"Announce in chat","optional":true}` to `steps`.
Use exactly those step keys. The comma-separated form in Settings generates different keys.
Choose one reporter per subscription. Turn off any explicit reporting instructions for this test.

## Hermes

Use a dedicated profile with [in-process plugins](https://github.com/NousResearch/hermes-agent/blob/6030806d3896835294d4af8f54e28b274cc29bf6/hermes_cli/plugin_isolation.py).
Keep isolated installations isolated. The plugin needs the gateway's task-local session context.
Use an ordinary unbatched MCP webhook route that starts an agent turn.
Find its `mcp-…` route name with `hermes webhook list`. A delivery-only route starts no turn.
Check that the gateway startup log lists the Datum MCP tools. A verified webhook can still work without them.
For a managed Hermes installation with its prerequisites, install missing MCP support with `hermes pm install --extra mcp`.

From a reviewed checkout of this repository, install the plugin at the exact revision you reviewed.

```sh
hermes plugins install 'OCMGR/ocmgr#plugins/hermes' --ref "$(git rev-parse HEAD)"
```

Merge this block into the profile's `config.yaml`. Replace `datum` in both places with the existing MCP server name.
Replace the route name and subscription. The MCP allowlist grants this plugin access to the named server.
It reuses the existing client's authorization. No additional key is needed.

```yaml
plugins:
  entries:
    datum-reporting:
      mcp_allowlist: [datum]
      settings:
        server: datum
        routes:
          mcp-datum-0123456789ab: sub_replace_with_your_subscription
```

Run `hermes plugins enable datum-reporting` and restart the gateway.
The plugin matches the [verified webhook](https://github.com/NousResearch/hermes-agent/blob/6030806d3896835294d4af8f54e28b274cc29bf6/gateway/platforms/webhook_mcp_events.py) against the original event ID, route, reporting reference and per-delivery chat.
It follows the first top-level turn. A human decision ends the wait. The turn's final result determines success or failure.
A turn that ends without completing, for example at its iteration limit, is reported as failed.

### Link runs back to Hermes

Datum can link each run to its chat in the Hermes Webapp.
The plugin reads the address from the profile's configuration. You do not enter it in Datum.

1. Set `webapp.enabled: true` and set `webapp.public_url` to the HTTPS address that your team uses to open Hermes.
2. Restart the gateway and trigger a new test event.
3. Sign in to Datum as an owner. Open the receipt in **Outbox** and choose **Allow links**.

You choose once for each Hermes address, and you can [stop the links later](#link-runs-back-to-openclaw).
If OpenClaw shares the address, it needs separate approval.
If the Webapp is off, or has no HTTPS public address, the plugin sends no address and no link appears.
Use a lowercase ASCII hostname. The Hermes plugin skips IP literals and internationalised names, including `xn--` labels. It still reports progress.
The older Hermes dashboard has a different address and gets no link.
A reader still needs their own access to Hermes. Hermes can open its home page after a sign-in. Open the link again to see the chat.

## OpenClaw

Use [MCP Events](https://docs.openclaw.ai/automation/mcp-events) with a local SQLite gateway.
Run `openclaw automations list --json`. Copy the job’s `id` and `schedule.options.server`.
Use an API-key-backed subscription. The gateway process needs two settings from its secret manager.

| Setting | Value |
| --- | --- |
| `DATUM_REPORTING_ORIGIN` | The HTTPS origin of the same Datum installation, without a path |
| `DATUM_MCP_API_KEY` | The exact key the MCP Events server connection uses for this subscription |

This key has general read and write access. Keep it out of plugin configuration, prompts and repositories.
A separate **Workflow reports only** key cannot report on an MCP subscription.
Use explicit reporting for OAuth-only subscriptions.

From the repository root, run `openclaw plugins install ./plugins/openclaw`.
OpenClaw may ask for local source and capability consent. For a non-interactive install, only after reviewing both, run
`openclaw plugins install ./plugins/openclaw --force --accept-capabilities`.
The plugin can remain disabled until configured.
Merge this into the existing OpenClaw configuration. Keep the original MCP Events plugin enabled.
If you use a plugin allowlist, include `datum-reporting`.

```json
{
  "plugins": {
    "entries": {
      "datum-reporting": {
        "enabled": true,
        "config": {
          "server": "datum",
          "jobs": [{
            "jobId": "replace-with-job-id",
            "subscription": "sub_replace_with_the_64_hex_digits"
          }]
        }
      }
    }
  }
}
```

Restart the gateway. The [completion hook](https://docs.openclaw.ai/plugins/hooks/reference) supplies a run ID.
The plugin opens `state/openclaw.sqlite` under the host's state directory read-only.
It matches [MCP ingress metadata](https://github.com/openclaw/openclaw/blob/727315d776a33d97cfddabb5915ef646acc01f94/src/cron/store/event-ingress.ts) to the cron receipt by receipt ID, job ID and exact run ID.
It checks up to the most recent 4,096 ingress rows. A long run on a busy gateway can fall outside that window.
PostgreSQL, other schemas, manual runs and missing or ambiguous receipts cannot supply this evidence.

### Link runs back to OpenClaw

Datum can link each run to its page in the OpenClaw Control UI.
The plugin reads the address from your OpenClaw configuration. You do not enter it in Datum.

1. Set `gateway.publicOrigin` to the HTTPS origin that your team uses to open OpenClaw.
2. Restart the gateway and trigger a new test event.
3. Sign in to Datum as an owner. Open the receipt in **Outbox** and choose **Allow links**.

You choose once for each address. Your choice applies to every OpenClaw run from that address.
Your choice has no end date. It also covers new jobs and other connections in this workspace that report the same address.
To stop the links, open a run in **Automations** and choose **Stop linking**.
At a terminal, use `ocmgr events run link --input '{"id":"…","address":"https://gateway.example.com","allowed":true}'`.

Datum keeps your choice after the runs expire. To change it without a run, open **Settings → Access** and find the address in **Run links**.
At a terminal:

1. Run `ocmgr events run addresses --json` and copy the `id` of the address.
2. Run `ocmgr events run address --id … --input '{"allowed":false}'`.

If `gateway.publicOrigin` is not set, or the Control UI is off, the plugin sends no address and no link appears.
A reader still needs their own access to OpenClaw to open the page.

## Check the result

1. Trigger a new test event. Open the matching receipt in **Outbox**.
2. Check the corresponding run in **Automations → Runs → Triggered by Datum**. For OpenClaw, wait for the job to finish.
3. For Hermes, ask the test agent to request clarification. Look for the request under **Home → Needs attention**. Reply in Hermes.
4. Verify that the run ends and the request closes. Check the receiving app separately before repeating any action.

If OpenClaw finishes without a definite announcement result, **Announcement** stays **Waiting**.
Check the target channel. This state creates no approval request. Only a later receipt can settle it automatically.

A failed run can show **Check outcome** in Outbox even if the gateway received the trigger.
Open the linked issue in **Needs attention** before repeating any action.

If the receipt has no report, verify the active subscription, case-sensitive step keys and host identifiers.
Check the gateway log for a reporting warning. Never replay a real member action just to repair a missing report.
To stop observing, disable `datum-reporting` on the host, restart it and choose **Stop reporting** for the subscription in Datum.

## Privacy and reliability

The plugins send delivery and subscription IDs, hashed execution and update IDs, sequence numbers and step states.
When `gateway.publicOrigin` is set, the OpenClaw plugin also sends that address, the Control UI base path, the job ID and the run ID.
When `webapp.public_url` is set, the Hermes plugin also sends that address and the session ID.
They omit chat content, prompts, tool arguments, answers and provider error text.
The reported address and IDs expire with the workflow dispatch after 14 days. Erasing a member also removes them when it removes the linked dispatch.
Datum keeps the workspace's address decision and the identity of the owner or operator who made it beyond run expiry and member erasure.
The audit history also retains the address. Keep personal data and secrets out of gateway addresses and base paths.
The plugins add no database tables or listeners.
They rely on the existing host's delivery history. Pending reports live in memory with a limit of 32.
Hermes keeps at most 256 incoming bindings for an hour and 256 active turns for a day.
Hermes retries recognized connection failures and timeouts. OpenClaw retries timeouts, network errors, 429 and 5xx responses.
Both retry at most twice with identical IDs. A full queue or a restart can lose an observation.
Neither plugin retries the underlying agent work.

Run `node --test scripts/*reporting.test.mjs` and `python3 -B scripts/hermes-reporting-test.py` from the repository root.
These tests use simulated hosts and local SQLite. Verify a test subscription before enabling production workflows.

## Run the live Outbox regression suite

Run `scripts/live-host-prereqs.sh` once per machine, then `pnpm ci:local live`
from a clean checkout. Use Docker Desktop on macOS or Docker Engine on Linux,
OpenSSL and pnpm. Leave ports 19893–19898 free and run one copy at a time.
On Linux, install Chromium's system packages once, as root:
`sudo env "PATH=$PATH" pnpm --filter @ocmgr/web exec playwright install-deps chromium-headless-shell`.
Use the repository's Node for CI. Only OpenClaw needs Node 24. The script
installs Node 24.24.0 privately alongside OpenClaw and IRC 2026.12.16.

Install curl, tar, git and shasum or sha256sum. The script needs no root access.
Hermes installs from its own `uv.lock`, with the `mcp` extra, into a private
environment. It uses Python 3.14, which this Hermes revision needs for its
gateway, and uv downloads a managed build when the machine has none.
Set `DATUM_LIVE_PYTHON` to an interpreter path to use another one.

```sh
scripts/live-host-prereqs.sh
scripts/live-host-prereqs.sh --check
pnpm ci:local live
```

CI reads `~/.ocmgr/live-hosts/env` automatically. If you set
`OCMGR_LIVE_HOSTS_DIR` for setup, point `OCMGR_LIVE_HOSTS_ENV` at its `env` file
for CI. Exported host paths take precedence. A missing prerequisite fails the run.
The release train requires `live` alongside `all`. Pull requests run it when
`node scripts/ci-changed.mjs` lists the live suites.

To run by hand, install workspace dependencies first with `pnpm install`.
Use absolute paths to an installed OpenClaw CLI (tested with 2026.12.16), its matching
unpacked IRC plugin, and Python (tested with 3.14) with the Hermes revision above and MCP support installed.
For the IRC plugin, unpack `npm pack --ignore-scripts @openclaw/irc@2026.12.16` into a separate directory
and point the variable at the extracted `package` folder.

```sh
export DATUM_HERMES_PYTHON=/absolute/path/to/hermes/venv/bin/python
export DATUM_OPENCLAW=/absolute/path/to/live-hosts/bin/openclaw
export DATUM_IRC_PLUGIN=/absolute/path/to/irc/package
docker build -t ocmgr-outpost:https-webhooks -f deploy/events/Dockerfile.outpost .
pnpm --filter @ocmgr/web exec playwright install chromium --only-shell
pnpm --filter @ocmgr/web build
OCMGR_HOST_REPORTING_LIVE=1 OCMGR_REQUIRE_DOCKER=1 \
  pnpm exec vitest run apps/api/test/host-reporting-live.test.ts \
    apps/api/test/attention-live.test.ts --no-file-parallelism --maxWorkers 1 --reporter=verbose
```

Rebuild the web app after UI changes. The suite starts temporary host profiles, installs
the two reporting plugins from this checkout and uses a local scripted model. It runs
Postgres, Outpost, RabbitMQ, Redis and a private IRC server in Docker. The IRC container
installs ngIRCd from Alpine at startup. Image and package downloads require network access.
No personal chat account, provider API keys or public webhook are needed.

The test drives five fictional member events through both hosts. It checks approval,
denial, clarification, signed redelivery, restart, a temporary callback outage and a lost
report acknowledgement. It also checks a model error, recovery and a missing report. An independent chat client checks the messages. Stopping chat
must leave a successful execution and a failed announcement. Chromium checks filtered
receipts, delayed updates, Automations filters, step history and links back to the
matching receipt at desktop and phone widths.

The second test uses separate owner and teammate sessions. It checks Home counts,
assignment, mentions, resolution, reopening and muting. It exercises the notification
worker against a local Slack discovery fixture and recording poster. It verifies
recipients, private links, omitted comments and duplicate prevention without contacting
Slack. To run just this test, use the same command with only `attention-live.test.ts`.
That test needs a web build, Chromium and Docker for PostgreSQL, and can run without
either gateway. Both tests clean up their temporary resources and are skipped by default.
