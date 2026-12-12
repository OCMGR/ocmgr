# Secure SDLC

Status: **policy (owner)** — skeleton, not approved.

## Agent-driven development

Work starts from a binding brief. Codex works in disposable clones without production credentials. Opus verification is recorded as a GitHub review on the PR; the owner approves every merge. These are required steps; evidence is each PR, not the presence of this sentence.

TODO(owner): Define who requests and verifies the independent review, acceptable agent access and how review failures are resolved.

## Checks and release evidence

Local gates: Docker-required tests, lint, typecheck, matcher harness with unchanged baseline, production audit at high/critical, and the image build. CI runs on a workstation, not GitHub Actions: pull requests merge on targeted checks, and full CI runs on main before every release (ADR 0055). The image, self-host and restore evidence runs are `pnpm ci:local evidence`, which the release train runs every 28 days.

[local CI](../../../scripts/ci-local.mjs), [targeted selection](../../../scripts/ci-changed.mjs), [release publication](../../../scripts/release-version.mjs), [matcher baseline](../../../fixtures/baseline.json), [CI gate tests](../../../test/ci-gates.test.ts), ADR 0028, ADR 0055.

## Vulnerabilities and separation

TODO(owner): Define vulnerability triage/remediation targets, test-data rules, production separation, review of dependency exceptions and external testing cadence. No agent receives production secrets to complete a code brief.


Audit exceptions live in [.pnpm-audit-ignore.json](../../../.pnpm-audit-ignore.json),
validated by its [schema](../../../.pnpm-audit-ignore.schema.json) and
[tests](../../../test/audit-ignore.test.ts). Each entry names a GHSA, specific
reason, accountable owner and expiry. Keep `auditConfig.ignoreGhsas` in
[pnpm-workspace.yaml](../../../pnpm-workspace.yaml) exactly in sync (the spelling
used by pinned pnpm 11.7). Expired exceptions fail CI. Do not ignore registry
errors or all unfixable findings. The starting inventory is empty; a moderate
finding does not need an exception under the selected high/critical gate.
