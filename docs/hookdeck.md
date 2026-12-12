# Hosted webhook URLs through Hookdeck

Set `OCMGR_HOOKDECK_API_KEY` in the hosted app's secret environment and restart the app. Use an Event Gateway project API key that can read connections and manage sources, destinations and connections. Set `OCMGR_PUBLIC_URL` to the app's public HTTPS origin; the destination must remain reachable independently of the gateway domain. The existing vault master keys must be configured.

A workspace owner chooses **Webhook URL** from a source row’s menu or detail panel. Both actions prepare the URL and show it in that row’s panel with its transport, setup hint and copy control. OCMGR checks the key, prepares the gateway resources, and shows the URL returned by Hookdeck. Copy that URL into the provider's webhook settings, except Calendly and Typeform: their enabled subscriptions switch automatically on the next sync. GitHub App and Slack manifest creation initially use the direct endpoint; after the app's signing secret is stored, replace its webhook request URL with this generated URL.

Configure a custom domain in the Hookdeck project's settings first, including DNS and certificate activation. OCMGR uses the returned source URL, so an active custom domain needs no separate OCMGR setting. Circle, Calendly, Typeform, HubSpot and unsigned generic URLs also carry their private receiver key as an appended path. After a domain change, refresh the webhook URL and update the provider. See [Hookdeck project settings](https://hookdeck.com/docs/platform/event-gateway-projects).

## Terminal and API

Every setup action is also available to an administrator:

```sh
ocmgr connection list --json
ocmgr connection webhook <connectionId> --dry-run --json
ocmgr connection webhook <connectionId> --json
ocmgr connection verify <connectionId> --json
```

REST: `POST /v1/connections/{id}/webhook`, with JSON `{}` or `{"dryRun":true}`. MCP: `prepare_connection_webhook`, with `id` and optional `dryRun`. They return `url`, `transport`, `status`, a human-readable `hint`, and `urlContainsSecret` for masking private URL paths. Dry run performs no provisioning or vault writes. Reads and ordinary page views never create remote resources.

Without an API key, new connections show direct URLs. An invalid or insufficient key returns a direct URL with an unavailable warning and does not save gateway state. Once a URL has been provisioned, key removal, a wrong project, or an outage retains that URL with an unavailable warning. The UI never silently replaces an established gateway URL with a direct one.

## Supported sources and authentication

- GitHub and Slack use Hookdeck's corresponding source types with the source signing secret. Slack's source handles its URL challenge. OCMGR still verifies each original vendor signature.
- Generic webhooks with HMAC authentication can pass through the gateway; OCMGR verifies the original body and signature. Mappings with synchronous challenges stay direct.
- Circle attendance, HubSpot, and generic secret-URL sources use a `WEBHOOK` source with an exact secret-path filter. Hookdeck forwards the caller's appended path to the secret-free OCMGR destination URL. OCMGR independently verifies that secret before accepting the delivery. The destination never adds the secret to an unauthenticated request. This uses Hookdeck's documented [path forwarding](https://hookdeck.com/docs/destinations#path) and [filters](https://hookdeck.com/docs/filters).
- Calendly and Typeform use their native gateway source types with the connection’s separate webhook signing key. Their URL secrets use the same protected path forwarding. OCMGR still checks the original provider HMAC before durable intake.
- Polling-only connectors do not expose this action. The Sources menu and panel use `list_connectors.webhook` (`GET /v1/connectors`, `ocmgr connection kinds --json`), derived from the connector’s webhook surface; enrichment, judgment, CSV, Slack exports, polling pieces and sink-only pieces have no item.

Circle's **Test webhook** receives Hookdeck's immediate acknowledgement; Hookdeck does not relay the destination's synchronous response. Inspect its delivery and OCMGR's ignored setup-probe receipt before activating the workflow. Neither the acknowledgement nor the probe proves real attendance collection. Without a gateway key, Circle keeps its direct URL and OCMGR answers the probe itself.

Each connection has a separate random gateway delivery token, encrypted alongside its credentials. Hookdeck adds it in a custom destination header, leaving vendor signature headers intact. Only that token, a provisioned native source, and a matching signing-secret fingerprint allow OCMGR to accept delayed Slack or Calendly deliveries beyond their normal freshness windows. Calendly additionally binds the gateway state to the receiving connection and current URL secret. The original provider HMAC and other native checks still apply. An ordinary request with Hookdeck-looking headers cannot bypass them.

Calendly and Typeform workers read the saved prepared URL without contacting gateway management. Existing subscriptions switch on the next sync, usually within 15 minutes. Typeform all-forms discovery updates existing form subscriptions and uses the same URL for newly discovered forms. A stale secret or receiver binding stops enabled collection with an instruction to prepare again; unreadable gateway state requires operator repair. Disabling collection still cleans up existing provider subscriptions. Removing the management key preserves the prepared URL.

Resources are upserted with a stable workspace/connection name. Retries use exponential backoff (60-second base, ten attempts) for 408, 409, 429 and 5xx responses. A short vault-backed lease serializes setup; network calls hold no database transaction except the shared destination read/update described below. Partial failures can be retried. Existing inbound deduplication prevents repeated provider deliveries from being processed twice.

## Pace deliveries to this instance

Hookdeck can queue a provider's burst and limit delivery attempts to each connection. Set `OCMGR_HOOKDECK_CONNECTION_RATE` to `N` or `N/second`, `N/minute` or `N/hour`. OCMGR accepts integers from 1 to 999999; zero, negative, fractional and larger values are invalid. Unset or empty means no OCMGR rate limit; whitespace alone is invalid. For connector-kind overrides, set `OCMGR_HOOKDECK_CONNECTION_RATES`, for example `github=10,discourse=300/minute`. Each kind may appear once. The entire configuration must be valid, including the default when an override matches.

These are instance operator settings, like the Hookdeck project key, rather than tenant-editable connection properties. The same environment applies through REST (`POST /v1/connections/{id}/webhook`), CLI (`ocmgr connection webhook <id> --json`) and MCP (`prepare_connection_webhook`). No new tool, route or parity exception is needed. Restart the app after changing its environment; a local CLI uses its own process environment.

OCMGR sends `config.delivery_policy: { rate, period }` when it upserts a destination. Each connection has its own destination and delivery token, so the configured rate applies independently to each connection, across every workspace. It is not an aggregate instance limit. Hookdeck's project throughput also caps each destination independently.

Existing routes are not migrated automatically. Prepare an existing route again through any of the three surfaces to apply a changed configured rate. Preparation uses the same stable destination name and delivery token; repeated preparation with the same setting is idempotent. Ordinary preparation can overwrite a rate set manually in Hookdeck. Credential rotation preserves the destination's current rate, including pending rotations completed by the worker. With no configured rate, OCMGR omits `delivery_policy`; this is not an explicit request to clear an existing destination's rate. Use Hookdeck to clear it. Invalid configuration returns `unavailable`, names the variable without exposing its value, and performs no gateway or vault writes, including for legacy connections missing generated secrets.

Webhook intake counts at most `OCMGR_WEBHOOK_RECEIVING_PER_CLIENT` requests per client address (default eight) while their bodies are still arriving, and releases each one when its body arrives. Requests still receiving a body share that address cap. Separately, when no `OCMGR_WEBHOOK_DB_SLOTS` slot frees within `OCMGR_WEBHOOK_DB_WAIT_MS`, intake answers `429` (`database_busy`). Hookdeck retries a `429` under the configured ten-retry policy; retry exhaustion and event retention still bound recovery. Pacing intake does not cap the asynchronous ingestion worker's backlog.

## Pace the whole cell

A rate per connection does not protect an instance from many connections at once. Set `OCMGR_HOOKDECK_CELL_RATE` before preparing new routes to pace them together in the instance's Hookdeck project (ADR 0058). Existing dedicated routes are not migrated and remain outside this aggregate limit. It takes `N`, `N/second`, `N/minute`, `N/hour` or `N/concurrent`, with `N` from 1 to 999999.

With it set, preparing a route does this:

1. OCMGR upserts one shared destination, `ocmgr-cell`. Its URL is the origin of `OCMGR_PUBLIC_URL`, with path forwarding on and no authentication.
2. The destination's `delivery_policy` gets the cell rate. When `OCMGR_HOOKDECK_CONNECTION_RATE` is set, it also gets delivery groups keyed on `headers.x-ocmgr-connection`, at that rate. A connection whose kind has a rate in `OCMGR_HOOKDECK_CONNECTION_RATES` gets a group override keyed by its connection ID. Overrides for other connections stay as they were. Hookdeck allows up to 100 overrides and up to 100,000 deliveries per period for both the default group rate and each override.
3. OCMGR upserts a transformation for the route, named like its other resources. It sets `x-ocmgr-gateway-token`, `x-ocmgr-connection` and the receiver path from the transformation's environment. The handler does not read or write the body, content type or content encoding. A live check on 2026-12-11 confirmed that Hookdeck then delivers the original body bytes, content type and length unchanged, including non-canonical JSON, form and CRLF text, so vendor signatures still verify. A transformation that changed the body would re-serialize it; do not add one.
4. OCMGR upserts a connection named `<route>-cell` on the source, with the filter (if any), the transformation and the retry rule. Preparing an existing dedicated route with cell pacing enabled returns `unavailable` before gateway writes, preserving its URL, token and live connection. Hookdeck cannot change a connection's destination, and separate create/disable calls cannot guarantee a cutover without duplicate delivery or an outage. If the first Prepare is interrupted, retry with the same routing mode. The gateway may already have created the connection.

Per-kind rates under cell pacing need `OCMGR_HOOKDECK_CONNECTION_RATE` too, as the default group rate. `doctor` and preparation refuse the combination without it. Rotation follows the route's saved shape: a cell route updates only its transformation, and a legacy route updates its dedicated destination. Pending rotations finish in their original shape even when cell pacing has since been enabled, so the hourly sweep needs none of these settings. Moving a cell-paced route back to its own destination is not supported: preparation returns `unavailable` until `OCMGR_HOOKDECK_CELL_RATE` is set again.

Prepare checks the existing destination’s receiver origin, root path, POST method and forwarding settings before updating its policy by ID. A destination belonging to another cell must be corrected by the operator. Rotation verifies the destination and transformation code before updating the route’s environment.

Shared destination read/update calls take a database-wide advisory transaction lock across workspaces and processes. A competing preparation returns `unavailable`; retry it after the first finishes. This short transaction holds no tenant row or vault locks. All processes must use the same cell database and rate settings, and each cell must have its own Hookdeck project. Dashboard edits and writers outside this database do not take the lock; a later Prepare can overwrite them.

Set the rates as the cell's tier can ingest, not as the current Hookdeck plan allows: ADR 0058 lists the starting values per tier. A plan's own throughput limit caps the cell rate until the plan is upgraded.

Watch the destination's queue length and oldest pending event in Hookdeck's metrics. Configure a backpressure issue trigger, so that a queue that keeps growing opens an issue. See [Control throughput](https://hookdeck.com/docs/use-cases/receive-webhooks/control-throughput-queue-events).

## Rotate a gateway delivery credential

A source with a gateway route shows **Rotate gateway credential** in its
**Settings → Webhook**, or **Finish credential rotation** when one is pending.
Opening Settings only runs a dry run. Confirm the action. OCMGR creates the replacement
on the server and never returns either delivery credential. The provider URL,
receiver/signing secrets, OAuth grant, collection settings and source/sink
verification stay unchanged. This action needs an existing, unchanged gateway
route and a working management key; direct-only sources have nothing to rotate.

The same admin operation is `ocmgr connection webhook <connectionId>
--rotate-delivery-token --json`, REST `POST /v1/connections/{id}/webhook` with
`{"rotateDeliveryToken":true}`, or MCP `prepare_connection_webhook` with
`rotateDeliveryToken: true`. Add `--dry-run` / `dryRun: true` for a write-free
preview. Each completed explicit rotation replaces the current credential;
an ordinary refresh does not rotate a completed credential.

To finish a pending rotation, use `--finish-pending-rotation-only` or
`finishPendingRotationOnly: true`. If another operator or the hourly sweep
has already finished, this leaves the current credential in place.

Require `status: ready` and `deliveryTokenRotation: complete` before treating
the previous credential as revoked. OCMGR reads the route and destination first,
then updates the dedicated destination’s authentication key or the cell route’s
transformation environment. It reads the updated resource back, using
`include=config.auth` for a dedicated destination. If the gateway omits or
redacts the key, its acknowledgement of the update confirms the write. A complete key that differs, or a change to any other setting,
leaves the rotation pending.

If gateway acknowledgement, confirmation or local promotion fails, the result is
unavailable with `deliveryTokenRotation: pending`. The vault retains exactly one
replacement candidate alongside the active key, and both are accepted for that
same prepared receiver while recovery is pending. A delivery credential only
marks a request as having come through the gateway, which lets a queued Slack or
Calendly delivery keep its original timestamp; provider signatures, secret paths
and source bindings still apply. Retry **Refresh webhook URL** or the same command
to send that same candidate again. Success promotes it and immediately stops
trusting the previous key. Do not copy delivery keys between systems, or clear
vault fields except as the deleted-route steps below say.

An explicit rotation refuses a route whose source settings, source URL or gateway
destination have changed, or that the gateway no longer has. **Refresh webhook
URL** (the command without the flag) re-provisions such a route as it always does,
resetting retry rules to OCMGR's defaults, and finishes any pending rotation with
the same candidate. A route that answers 404 or 410 re-provisions only if this
management key is not visibly from another project.

With nothing pending, a route the gateway no longer has refuses both Prepare and
rotation, because a 404 cannot be told apart from a management key of another
project, and re-provisioning under the wrong key would replace the URL a customer
was given. Check the key first. If the route really was deleted, clear its saved
state with `update_connection` (REST `PATCH /v1/connections/{id}`), setting
`credentials.hookdeckState` and `credentials.hookdeckDeliveryToken` to `null`,
then run Prepare. It builds a new route and URL, which the provider must be given.
Clearing credentials resets the connection's last verification, so verify it again.

A pending rotation appears in connection health as `gateway_rotation_pending`
(`attention`, with `since` and `fix.action: finish_rotation`), so it shows on
Sources and in the digest without running Prepare. After 24 hours, which covers
about 17 hours of gateway retries, the reason becomes `gateway_rotation_overdue`.
**Neither credential is dropped at that point.** OCMGR cannot tell from intake
which one the gateway destination holds, and rejecting that one would fail queued
Slack and Calendly deliveries with a 401, which the retry rule does not retry.
Keeping both exposes less: a delivery credential only relaxes the provider's
timestamp check, so its signature is still required.

The hourly `analytics.refresh` job retries each unfinished rotation with the same
candidate, by the narrow update only, so a route that changed still waits for a
person, and it needs the management key. When one goes overdue it records one
`connection.unhealthy` event, which reaches any destination subscribed to that
topic, with or without the key. A gateway credential is not
the provider URL secret; rotating it does not revoke a leaked receiver URL or
provider signing key.

For diagnostics, inspect gateway delivery status and response without expanding
request headers or destination authentication fields. OCMGR's intake log excludes
the gateway header; the gateway's own authenticated request view may show it.

## Verify before switching a hosted customer

Provisioning is tested against fixtures matching the [Hookdeck API contract](https://api.hookdeck.com/2026-09-01/openapi); deployment acceptance still requires a real project.

1. Run the webhook command and require `status: ready`, `transport: hookdeck`. Inspect the project: its source must authenticate GitHub/Slack/Calendly/Typeform, retries must be enabled. For a dedicated route, check the connection's receiver URL on its destination. For a cell-paced route, check the cell origin on the shared destination and the connection's receiver path on its transformation.
2. Save the generated URL in the provider, or wait for Calendly/Typeform’s next enabled sync. Confirm Slack's URL challenge succeeds and send one representative event.
3. Inspect `ocmgr inbound list --connection <connectionId> --json` and Hookdeck's delivery history. Confirm successful receipt and processing.
4. Retry the same event in Hookdeck and confirm only one inbound event exists. Temporarily pause destination delivery, then resume after more than five minutes and verify a queued Slack event still arrives. Repeat after more than three minutes for Calendly, including a rejected direct stale delivery.
5. Verify routing delivers one new event to the expected destination. Restore normal delivery before completing the switch.

Hookdeck retains webhook payloads outside OCMGR. Configure its project retention and access controls for the hosted service's data policy; OCMGR's inbound erasure and retention jobs do not erase Hookdeck's copies. Removing the API key does not delete remote resources or disable delivery. For manually registered webhooks, leave the gateway by updating provider settings to the direct endpoint, draining queued events, then disabling the corresponding Hookdeck connection. Calendly and Typeform require an explicit operator migration of the saved gateway state before direct collection resumes. Otherwise their next sync reinstates the saved gateway URL. Removing the management key does not perform that migration.
