# Migrating from Common Room

Use the [Common Room migration runbook](migration.md) for preserved history and
cutover. The migration engine accepts REST v2, a deterministic MCP client and
completed bundles from the official CLI, product exports or S3. It reports what
the account permits, what arrived and what is still missing.

Start with `ocmgr migration inspect`. Prefer REST when the customer's account
permits reads. MCP is the other direct route, with account-specific pagination
and historical reach verified by a pilot. Files remain a supported fallback;
they are not assumed to include full history.

The earlier CSV-first instructions on this page are superseded. The legacy
`commonroom-export` catalogue mapping is a flat CSV adapter; it does not provide
migration-run reconciliation, reversible per-account grouping or a verified
all-token crosswalk. It must not be used to claim a complete Common Room
migration. Its list separator follows the S3 comma-separated contract.

## Historical imports

Follow [bundle preparation and extraction](migration.md#customer-operated-bundles).
Keep source API IDs separate from S3 contact tokens. A completed bundle has
immutable checksums, row identifiers and a coverage manifest. Historical imports
are silent: no Slack notifications, outbound automation or paid enrichment.

Imported emails remain unverified. Common Room groupings are unpinned import
links; separately identifiable account claims can be split. Subsequent extracts
respect human removals and negative assertions, including changed primary
tokens. Matching to a native account always enters review.

## Live integrations

Recreate required native connections and routing rules, then use
[`migration cutover`](migration.md#cutover) before ingesting the replacement
connection. A successful new event at the correct Slack destination is the
acceptance evidence. Test forum-category routes and new-member notifications
separately. Do not replay historical activity to prove routing.

Existing integrations that push Common Room Core API payloads can use
OCMGR's `/community/v1` compatibility surface with the destination URL and
credential changed. See [the compatibility contract](api-compat.md) for supported
routes and explicit 501 responses. Migration history and the live compatibility
gateway serve separate purposes.

A recurring CSV already written in the Common Room upload template can continue
through `commonroom-upload`, which is detected by
`Email or Identifier (Required)`:

```sh
ocmgr connection create --kind csv --config '{"path":"/path/to/weekly-contacts.csv","mapping":"commonroom-upload"}' --json
ocmgr connection verify CONNECTION_ID --json
ocmgr ingest CONNECTION_ID --json
```

That live upload connector follows the documented CSV matching policy. It is
not the historical migration connection and does not establish a crosswalk to
an old Common Room contact merely by sharing an email.

## Before cancelling Common Room

Download the reconciliation report. Verify coverage by source and date, review
unresolved relationships, reconstruct needed segment filters and confirm live
source health. Every remaining omission needs an explicit customer acceptance
reason. Required live workflows must pass; a migrated contact count alone does
not make the migration ready.

Common Room's ongoing enrichment subscriptions do not transfer. Accessible
role, company and location facts are retained as dated source assertions.
Configure a separately licensed enrichment provider only if the customer wants
future enrichment.
