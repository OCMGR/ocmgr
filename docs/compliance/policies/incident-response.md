# Incident response

Status: **policy (owner)** — skeleton, not approved.

## Severity and paging

TODO(owner): Define severity levels, the incident commander, primary and backup page recipients and acknowledgement targets.

## Containment and evidence

TODO(owner): Define how to isolate affected systems, revoke credentials, preserve restricted evidence and keep an incident timeline. Never paste payloads or keys into a public issue.

[Credential rotation](../credentials.md), [audit guards](../../../packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql).

## Customer and regulator notification

TODO(owner): Set contractual and applicable legal notification windows, responsible approver, recipients and communication templates.

TODO(owner): Keep the record of detected or reported unauthorised disclosures of personal information — what was disclosed, to whom, when it was detected and what was notified — as the evidence the privacy criteria ask for, separately from the incident timeline and without pasting payloads into it.

## Erasure and downstream copies

Use ADR 0016, ADR 0031 and ADR 0017. Sinks must receive erasure even if archived; event recipients must honour their own obligations. Transport retention is not permission to retain an erased attributable payload.

[Erasure tests](../../../packages/engine/test/redact.test.ts), [retention](../data-retention.md).

TODO(owner): Assign downstream notification, verification and post-incident review responsibilities.


[Private disclosure policy skeleton](../../../SECURITY.md) owns reporting channels
and response targets; the owner must verify the channel before publication.
