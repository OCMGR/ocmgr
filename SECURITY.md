# Security

## Report a vulnerability

Please report security problems privately. Do not open a public issue.

- **Preferred:** [GitHub private vulnerability reporting](https://github.com/OCMGR/ocmgr/security/advisories/new).
- **Email:** [support@ocmgr.com](mailto:support@ocmgr.com?subject=Security%20report). Put "Security report" in the subject.

Tell us the affected version or commit, the steps to reproduce, and the impact you expect. Do not send credentials, community data or member data. If you need them to show the problem, describe them instead.

## Supported versions

Datum is in 0.x. Only the latest release gets security fixes. A fix ships as a new patch release. We do not backport fixes to older releases while Datum is in 0.x.

## What to expect

Datum has one maintainer, so these targets can slip during holidays:

- We acknowledge your report within 3 business days.
- We triage it and tell you our assessment within 7 days.
- We fix critical and high-severity issues within 30 days.
- We agree a disclosure date with you, at most 90 days after your report.

We credit reporters in the published advisory, unless you ask us not to. There is no bug bounty.

## Scope

In scope:

- The code in this repository, self-hosted or hosted.
- The hosted service at app.ocmgr.com and customer subdomains of ocmgr.com.

Out of scope:

- Load tests or denial-of-service attacks, including against the live demo.
- Social engineering, phishing and physical attacks.
- Findings that need access to a real community's member data. Stop and report when you see data that is not yours.

## Safe harbour

We will not take legal action against research done in good faith inside this policy. Give us a reasonable time to fix a problem before you disclose it. Do not access, change or keep data that is not yours.

## Handling and evidence

Keep incident evidence private. Revoke exposed credentials and follow the
[erasure procedure](https://ocmgr.com/docs/admin/erasure) for affected sinks
and destinations.

Technical evidence includes [tenant isolation tests](packages/db/test/isolation.test.ts),
[audit history guards](packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql),
[vault tests](packages/vault/test), and [local CI](scripts/ci-local.mjs) (ADR 0055).
We do not claim a SOC 2 report or ISO certification.
