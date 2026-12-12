# Datum project status

> **Running today.** The web UI, the CLI, REST API and per-workspace OAuth 2.1 endpoint for MCP all use the same community graph.
> Sources include GitHub, Slack, Discourse, the generic webhook/push source and connectors that run in the isolated pieces host. The `packages/vault` module encrypts connection credentials. Enrichment adapters use the operator’s provider keys.
> A worker runs the pg-boss queue. It handles ingestion, matching, routing to Slack and outbound events. The self-host stack includes an optional backup schedule and restore test. The Render Blueprint describes a managed deployment, including optional billing.
>
> **Not built.** This repository does not provide a hosted deployment you can sign up for. OCMGR offers a [managed hosting waitlist](https://ocmgr.com/).

The optional identity judgment integration records and evaluates suggestions. Automated assist and veto decisions are pending. The agent privacy gateway supports pseudonymous references, policy-controlled forwarding and disclosure auditing. Sensitive custom fields are pending.

See the [connector coverage](connectors.md), [hosting guide](hosting.md) and [architecture decisions](decisions/README.md) for implementation details.
