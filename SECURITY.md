# Security

## Report a vulnerability

Please report security problems privately. Do not open a public issue.

- **Preferred:** [GitHub private vulnerability reporting](https://github.com/OCMGR/ocmgr/security/advisories/new).
- **Email:** [support@ocmgr.com](mailto:support@ocmgr.com?subject=Security%20report). Put "Security report" in the subject.

Tell us the affected version or commit, the steps to reproduce, and the impact you expect. Do not send credentials, community data or member data. If you need them to show the problem, describe them instead.

## Supported versions

Datum is in 0.x. Only the latest release gets security fixes. A fix ships as a new release. We do not backport fixes to older releases while Datum is in 0.x.

## What to expect

Datum has one maintainer. We aim to meet these targets, but they are not guarantees:

- Acknowledge your report within 3 business days.
- Triage it and tell you our initial assessment within 7 business days.
- Provide a fix or mitigation for confirmed critical and high-severity issues within 30 days.
- Coordinate a disclosure date with you, aiming for disclosure within 90 days of your report.

If a target slips, we aim to explain the delay and share a revised estimate. We prioritise other confirmed issues according to their impact.

We credit reporters in the published advisory, unless you ask us not to. There is no bug bounty.

## Scope

In scope:

- The code in this repository, self-hosted or hosted.
- The hosted service at app.ocmgr.com and Datum-operated customer subdomains of ocmgr.com.

Please test only with accounts and data you control, on our hosted service or an installation you have permission to test. This policy does not authorise testing other people's self-hosted installations or third-party services.

Do not use:

- Load tests or denial-of-service attacks, including against the live demo.
- Social engineering, phishing and physical attacks.

Data-exposure vulnerabilities are in scope. If you encounter data that is not yours, stop testing and report what happened without copying or sharing that data.

## Safe harbour

We will not take legal action against research done in good faith inside this policy, including accidental data exposure that you stop and report as described above. We cannot make this commitment on behalf of third parties. Give us a reasonable time to fix a problem before you disclose it. Do not deliberately access, change or keep data that is not yours.

## Handling and evidence

Keep incident evidence private. If you administer an affected installation,
revoke exposed credentials. When member data needs to be erased, follow the
[erasure procedure](https://ocmgr.com/docs/admin/erasure), including affected sinks
and destinations.

Technical evidence includes [tenant isolation tests](packages/db/test/isolation.test.ts),
[audit history guards](packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql),
[vault tests](packages/vault/test), and [local CI](scripts/ci-local.mjs) (ADR 0055).
We do not claim a SOC 2 report or ISO certification.
