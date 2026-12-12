# Security

Status: **policy (owner)** — disclosure and support skeleton pending approval.

## Supported versions

TODO(owner): List supported release versions/branches and security backport
windows. The repository's development version is not a support commitment.

## Report a vulnerability privately

TODO(owner): Publish and verify the monitored disclosure address and encryption
method, or enable GitHub private vulnerability reporting and confirm its URL.
Use the repository's private advisory flow if enabled; do not put credentials,
community data or exploit details in public issues. This skeleton does not
assert that a monitored reporting channel already exists.

## Response targets

TODO(owner): Set acknowledgement, triage, update and coordinated disclosure
response targets, including who covers owner absence. Define severity-based
remediation targets and credit preferences with the reporter.

## Handling and evidence

Follow the [incident-response skeleton](docs/compliance/policies/incident-response.md)
and [secure SDLC](docs/compliance/policies/secure-sdlc.md). Preserve restricted
incident evidence, revoke exposed credentials using the
[inventory](docs/compliance/credentials.md), and fulfil erasure obligations to
sinks and destinations.

Technical evidence includes [tenant isolation tests](packages/db/test/isolation.test.ts),
[audit history guards](packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql),
[vault tests](packages/vault/test), and [local CI](scripts/ci-local.mjs) (ADR 0055).
No SOC 2 report or ISO certification is claimed by this policy skeleton.
