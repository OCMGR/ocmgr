# Business continuity

Status: **policy (owner)** — skeleton, not approved.

## Recovery objectives

TODO(owner): Approve full-data RPO, decision-data RPO and service RTO. Nightly full and hourly decision dumps are mechanisms, not measured recovery guarantees.

## Backup and recovery procedure

[Backups](../../hosting.md#backups), [restore command](../../../packages/cli/src/commands/restore.ts) (a synthetic restore runs every 28 days through [restore.sh](../../../scripts/evidence/restore.sh), ADR 0055), ADR 0014. Keep decryption and master keys separately from dumps; retain keys required by retained backups.

## Restore evidence

Monthly first-Monday 05:23 UTC synthetic restore produces `restore-test-result.json`, requested retention 400 days. It is not a restore of production data.

TODO(owner): Name the production drill owner, secure artifact archive, retention setting/plan limitations, evidence location, production RPO/RTO measurement and recovery approval.

## Loss of vendor or owner availability

TODO(owner): Record alternate operator access, supplier outage procedures and the dependency recovery order.

[Exit runbook](../../hosting.md#leaving-render).
