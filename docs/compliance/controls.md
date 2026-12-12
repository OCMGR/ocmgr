# Controls and evidence

Scoped crosswalk to [AICPA Trust Services Criteria](https://www.aicpa-cima.com/resources/download/2017-trust-services-criteria-with-revised-points-of-focus-2022)
and [ISO/IEC 27001:2022](https://www.iso.org/standard/27001).
Mappings are repository-specific interpretations, not equivalences between the
frameworks or a certification assertion. References use the 2017 TSC (2022
revised points of focus) and 2022 Annex A numbering. A `Clause n.n` reference is
a management-system clause of the standard's body rather than an Annex A
control, and is used where the requirement has no control: risk assessment is
clause 6.1.2, which no Annex A control states. The owner/auditor must
confirm applicability and the complete Statement of Applicability. A repository
row evidences only the named technical mechanism, not the whole criterion.

`policy (owner)` rows link unapproved skeletons. Their existence does not prove
implementation. Paths are relative to this page; the repo test checks paths,
ADR numbers, nonempty evidence and policy links. Updating the code-derived
inventories in the same PR is how this matrix remains partly generated.

| SOC 2 TSC | ISO/IEC 27001:2022 | Repository control | Status | Evidence |
|---|---|---|---|---|
| CC1.1 | A.5.1 | Ethics and security commitments | policy (owner) | [information-security](policies/information-security.md) |
| CC1.2 | A.5.35 | Independent oversight | policy (owner) | [information-security](policies/information-security.md) |
| CC1.3 | A.5.2 | Security responsibilities | policy (owner) | [information-security](policies/information-security.md) |
| CC1.4 | A.6.3 | Competence and training | policy (owner) | [information-security](policies/information-security.md) |
| CC1.5 | A.6.4 | Accountability | policy (owner) | [information-security](policies/information-security.md) |
| CC2.1 | A.5.9 | Information inventory | policy (owner) | [privacy](policies/privacy.md) |
| CC2.2 | A.5.1 | Internal policy communication | policy (owner) | [information-security](policies/information-security.md) |
| CC2.3 | A.5.24 | External incident communication | policy (owner) | [incident-response](policies/incident-response.md); [disclosure skeleton](../../SECURITY.md) |
| CC3.1 | A.5.1 | Security objectives | policy (owner) | [information-security](policies/information-security.md) |
| CC3.2 | Clause 6.1.2 | Risk assessment | policy (owner) | [information-security](policies/information-security.md) |
| CC3.3 | A.5.3 | Fraud and conflicting duties | policy (owner) | [information-security](policies/information-security.md) |
| CC3.4 | A.5.22 | Change and supplier risk | policy (owner) | [vendor-management](policies/vendor-management.md) |
| CC4.1 | A.5.35 | Periodic control evaluation | policy (owner) | [information-security](policies/information-security.md) |
| CC4.2 | A.5.36 | Track and resolve control gaps | policy (owner) | [information-security](policies/information-security.md) |
| CC5.1 | A.5.1 | Approved control activities | policy (owner) | [information-security](policies/information-security.md) |
| CC5.2 | A.8.25, A.8.28 | Secure development lifecycle and coding standards | policy (owner) | [secure-sdlc](policies/secure-sdlc.md) |
| CC5.3 | A.5.37 | Operating procedures | policy (owner) | [change-management](policies/change-management.md) |
| CC6.2 | A.5.16 | Provision and remove access | policy (owner) | [access-control](policies/access-control.md) |
| CC6.3 | A.5.18 | Review access rights | policy (owner) | [access-control](policies/access-control.md) |
| CC6.4 | A.7.1 | Physical access to devices and hosting | policy (owner) | [access-control](policies/access-control.md) |
| CC7.2 | A.8.16 | External monitoring and response ownership | policy (owner) | [logging-monitoring](policies/logging-monitoring.md) |
| CC7.3 | A.5.25 | Incident assessment | policy (owner) | [incident-response](policies/incident-response.md); [disclosure skeleton](../../SECURITY.md) |
| CC7.4 | A.5.26 | Incident response | policy (owner) | [incident-response](policies/incident-response.md); [disclosure skeleton](../../SECURITY.md) |
| CC7.5 | A.5.27 | Recovery and lessons learned | policy (owner) | [incident-response](policies/incident-response.md); [disclosure skeleton](../../SECURITY.md) |
| CC8.1 | A.8.32 | Protected main and recorded review | policy (owner) | [change-management](policies/change-management.md) |
| CC9.1 | A.5.30 | Business disruption planning | policy (owner) | [business-continuity](policies/business-continuity.md) |
| CC9.2 | A.5.19, A.5.20, A.5.23 | Supplier and cloud contracts | policy (owner) | [vendor-management](policies/vendor-management.md) |
| A1.1 | A.8.6 | Capacity planning and recovery objectives | policy (owner) | [business-continuity](policies/business-continuity.md) |
| P1.1 | A.5.34 | Privacy notice | policy (owner) | [privacy](policies/privacy.md) |
| P2.1 | A.5.34 | Choice and consent | policy (owner) | [privacy](policies/privacy.md) |
| P3.1, P3.2 | A.5.34 | Collection purposes and consent | policy (owner) | [privacy](policies/privacy.md) |
| P4.1, P4.2 | A.5.34 | Use and retention purposes | policy (owner) | [privacy](policies/privacy.md) |
| P5.1, P5.2 | A.5.34 | Subject access and correction procedure | policy (owner) | [privacy](policies/privacy.md) |
| P6.1, P6.2 | A.5.14, A.5.34 | Authorised disclosure records and third-party agreements | policy (owner) | [privacy](policies/privacy.md) |
| P6.3 | A.5.26, A.5.34 | Record of unauthorised disclosures | policy (owner) | [incident-response](policies/incident-response.md); [privacy](policies/privacy.md) |
| P6.4, P6.5 | A.5.19, A.5.20, A.5.34 | Vendor privacy and breach-notification commitments | policy (owner) | [vendor-management](policies/vendor-management.md); [privacy](policies/privacy.md) |
| P6.6 | A.5.24, A.5.26, A.5.34 | Breach notification to subjects, customers and regulators | policy (owner) | [incident-response](policies/incident-response.md); [disclosure skeleton](../../SECURITY.md) |
| P6.7 | A.5.34 | Accounting of information held and disclosed, on request | policy (owner) | [privacy](policies/privacy.md) |
| P7.1 | A.5.34 | Accuracy review and correction | policy (owner) | [privacy](policies/privacy.md) |
| P8.1 | A.5.34 | Privacy complaints and ongoing monitoring | policy (owner) | [privacy](policies/privacy.md) |
| CC6.1 | A.8.3, A.5.15 | Tenant and role boundaries | repository | [migrations.test.ts](../../packages/db/test/migrations.test.ts); [isolation.test.ts](../../packages/db/test/isolation.test.ts); ADR 0004 |
| CC6.1 | A.8.24, A.5.17 | Credential encryption, inventory and rotation | repository | [credentials.md](../../docs/compliance/credentials.md); [credential-inventory.test.ts](../../test/credential-inventory.test.ts); [test](../../packages/vault/test); [rotate.ts](../../packages/vault/src/rotate.ts); ADR 0015 |
| CC6.5, C1.2, P4.3 | A.8.10 | Permanent erasure tombstone with retained history | repository | [erasure-tombstone.test.ts](../../packages/engine/test/erasure-tombstone.test.ts); [redact.test.ts](../../packages/engine/test/redact.test.ts); [redact.ts](../../packages/engine/src/redact.ts); ADR 0016 |
| CC6.6 | A.8.20, A.8.22 | Private hosted services and isolated pieces | repository | postgres-flex.mjs (ocmgr-internal `deploy/fly/postgres-flex.mjs`) (new cells), postgres.yaml (ocmgr-internal `deploy/fly/postgres.yaml`) (single option); pieces.yaml (ocmgr-internal `deploy/fly/pieces.yaml`); [pieces-boundary.test.ts](../../test/pieces-boundary.test.ts); ADR 0028 |
| CC6.7, C1.1 | A.8.11, A.5.14 | Minimal reads and personal-data export gate | repository | [settings.ts](../../packages/events/src/settings.ts); [runtime.ts](../../packages/engine/src/sinks/runtime.ts); ADR 0031 |
| CC6.8, CC7.1 | A.8.8, A.8.19 | Reviewed dependency installations and audit | repository | [ci-local.mjs](../../scripts/ci-local.mjs); [install.test.ts](../../packages/pieces/host/test/install.test.ts); ADR 0028 |
| CC7.2 | A.8.15 | Immutable attributed audit history | repository | [0005_history_guards_redactor_columns_workspace_lock.sql](../../packages/db/migrations/0005_history_guards_redactor_columns_workspace_lock.sql); [migrations.test.ts](../../packages/db/test/migrations.test.ts) |
| A1.2, C1.1 | A.8.13 | Encrypted backup and restricted backup role | repository | [backup.ts](../../packages/cli/src/commands/backup.ts); [backup-role-guard.test.ts](../../test/backup-role-guard.test.ts); ADR 0014 |
| A1.1 | A.8.6 | Monthly database bounded-work evidence (plan and timing bounds, ADR 0039) | repository | [ci-performance.json](../../scripts/ci-performance.json); [ci-gates.test.ts](../../test/ci-gates.test.ts); ADR 0039 |
| A1.3 | A.5.30, A.8.13 | Synthetic restoration evidence every 28 days | repository | [restore.sh](../../scripts/evidence/restore.sh); [restore.ts](../../packages/cli/src/commands/restore.ts); ADR 0055 |
| CC8.1, A1.3 | A.8.29 | Installation and image evidence every 28 days | repository | [selfhost.sh](../../scripts/evidence/selfhost.sh); [image.sh](../../scripts/evidence/image.sh); [install.sh](../../deploy/droplet/install.sh); [deploy-contract.test.ts](../../test/deploy-contract.test.ts); ADR 0055 |
| C1.1, P4.2 | A.5.12, A.8.10 | Classified stores and bounded transport retention | repository | [data-retention.md](../../docs/compliance/data-retention.md); [oauth-jobs.ts](../../packages/engine/src/oauth-jobs.ts); ADR 0021; ADR 0026 |
| PI1.1 | A.8.26 | Declared API and input contracts | repository | [connector.ts](../../packages/core/src/connector.ts); [parity.test.ts](../../apps/api/test/parity.test.ts); [api.md](../../docs/api.md) |
| PI1.2 | A.8.26 | Validated source mappings and samples | repository | [catalogue.test.ts](../../packages/connectors/catalogue/test/catalogue.test.ts); ADR 0020 |
| PI1.3 | A.8.29 | Matcher precision and recall regression evidence | repository | [matcher](../../fixtures/test/matcher.test.ts); [baseline.json](../../fixtures/baseline.json) |
| PI1.4 | A.5.14 | Mapped downstream output and erasure | repository | [sinks.test.ts](../../packages/connectors/catalogue/test/sinks.test.ts); ADR 0031 |
| PI1.5 | A.8.13, A.8.3 | Stored information boundaries and recovery | repository | [migrations.test.ts](../../packages/db/test/migrations.test.ts); [restore.ts](../../packages/cli/src/commands/restore.ts); ADR 0032 |

Each rotation row's `rotated:` column is owner evidence: the inventory names
credentials and procedures, and a test keeps it complete against doctor's
environment schema and every connector input marked secret, but a name is not a
performed rotation.

The restore row's evidence is `restore-test-result.json` (date, commit, dump
bytes, restore seconds, verification outcome), written whether the restore
passed, failed or never ran. The installation row also produces
`image-sbom.cdx.json` when `syft` is installed, and `selfhost.json` with the
measured time. Both are kept on the workstation that ran `pnpm ci:local
evidence`; [README](README.md) records where and who archives them. A month
with no record (the workstation was off, or the train failed) is not restore
evidence.
