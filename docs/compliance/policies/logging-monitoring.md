# Logging and monitoring

Status: **policy (owner)** — skeleton, not approved.

## Actual log surface

This clone uses [Output](../../../packages/cli/src/output.ts) for results/stdout and progress/stderr. [serve and worker wiring](../../../packages/cli/src/commands/serve.ts) applies [redactDeliveryFields](../../../packages/events/src/logging.ts) to structured delivery fields. It is not a universal pino JSON stdout logger. Free-text notes and exceptions require separate review. Without SMTP, sign-in links may be written to server logs; restrict access and configure SMTP before hosted log export.

## Collection and access

Destination approved by the owner on 2026-12-05 for Fly Test: Grafana Cloud Loki in the OCMGR stack (EU region, the stack that already receives traces), 14-day retention, readable by the stack's users only. Collected: the web, worker and pieces apps' stdout/stderr, and from 2026-12-05 (owner approval) the Outpost events service's, through the separate Fly log shipper (hosting, ocmgr-internal `docs/hosted-fly-ops.md`). From 2026-12-06 (owner approval) the same destination also receives the hosted control plane's service and backup-job stdout/stderr, through a second shipper in the control plane's own Fly organisation (control plane, ocmgr-internal `docs/control-plane.md`). Not collected: any database's log, which carries statement text with literals. Do not collect credentials or community message bodies.

TODO(owner): Record the deployed image digest and prove delivery with a harmless operational event.

[Hosting](../../hosting.md), [retention inventory](../data-retention.md).

## Availability and alerts

Use external `GET /healthz?deep=1`. HTTP 503 means database unavailable or queue stuck/unreadable; inspect response status and run `ocmgr doctor --json` and `ocmgr jobs status --json`. Other non-200 responses indicate a proxy/configuration/HTTP failure; DNS, TLS, connection failure and timeout count as down. A green response alone does not establish worker admission readiness during startup.

[Health implementation](../../../apps/api/src/app.ts), [partition liveness](../../hosting.md#partition-liveness).

TODO(owner): Name the uptime provider, probe interval, timeout, locations, failure threshold, two alert recipients (down, queue stuck) and review cadence.
