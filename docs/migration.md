# Common Room migration

The migration engine supports REST v2, a deterministic read-only MCP SDK client,
and versioned export bundles. Synthetic acceptance includes 100,000 contacts and
one million activities. Live Common Room MCP compatibility and historical
completeness still require an authorized customer pilot; fixture results do not
establish a customer's access or complete history.

## Bind a source workspace

Run doctor, then create a dedicated connection. Use the exact Common Room room ID;
names and emails are never sufficient to bind workspaces or join extracts.

```sh
ocmgr doctor --json
ocmgr connection create --kind commonroom --config '{"sourceWorkspace":"ROOM_ID"}' --json
ocmgr connection connect CONNECTION_ID --json
ocmgr migration inspect CONNECTION_ID --transport mcp --json
```

Open the returned OAuth link while signed in as an OCMGR workspace owner.
The callback is `/connect/commonroom/callback`. Credentials and PKCE material
are encrypted in the workspace vault. For REST access, store `apiToken` through
the existing connection credential interface and inspect with `--transport rest`.
REST is preferred when the account permits extraction. Inspect reports available,
unavailable and unverified datasets separately; sampling is never a completeness
guarantee.

## Start, inspect and resume

Select one authoritative transport per dataset. Include every accessible dataset;
the reconciliation report explicitly lists omitted datasets. REST activities are
fetched independently; contact recent-activity summaries are not an archive.

```sh
ocmgr migration start --input '{"connectionId":"CONNECTION_UUID","sourceWorkspace":"ROOM_ID","datasets":[{"dataset":"contacts","transport":"rest"},{"dataset":"activities","transport":"rest"}]}' --json
ocmgr migration status MIGRATION_ID --json
ocmgr migration run MIGRATION_ID --pages 20 --json
ocmgr migration report MIGRATION_ID --out reconciliation.json --json
ocmgr migration resume MIGRATION_ID --json
ocmgr migration cancel MIGRATION_ID --json
```

The existing worker also processes pending runs. Each page, imported facts and
cursor commit together. Rate limits retain the vendor's retry time; expired
credentials pause for reauthorization. Resume preserves prior human identity
repairs. Cancel stops work and retains imported history.

Reports and records require admin authorization. `migration records MIGRATION_ID`
returns status metadata; `--include-data` explicitly includes personal source
assertions. JSON reports can also be downloaded from
`GET /v1/migrations/{id}/report`. Source payloads are never logged.

## Customer-operated bundles

Place `manifest.json` beside completed files. Each file names its dataset,
format (`jsonl`, `csv`, or bounded `cli-json`), dialect (`s3`, `product`,
`api`, `cli`, or `normalized`), SHA-256, optional row count and
`complete: true`. The version-1 manifest also declares `sourceWorkspace`,
`extractedAt` and coverage notes. Custom S3 columns must be explicitly listed
in each file's `customColumns`. S3 bundles require the vendor's
`_completion_marker_`; request full activity history and custom fields explicitly.

```json
{
  "version": 1,
  "sourceWorkspace": "ROOM_ID",
  "extractedAt": "2026-09-11T12:00:00.000Z",
  "files": [{
    "name": "contacts.jsonl",
    "dataset": "contacts",
    "format": "jsonl",
    "dialect": "s3",
    "sha256": "REPLACE_WITH_64_CHARACTER_SHA256",
    "complete": true,
    "customColumns": []
  }],
  "coverage": [{
    "dataset": "activities",
    "complete": false,
    "note": "Historical activities were not supplied."
  }]
}
```

```sh
ocmgr migration inspect CONNECTION_ID --bundle ./export --json
ocmgr migration start --bundle ./export --input '{"connectionId":"CONNECTION_UUID","sourceWorkspace":"ROOM_ID","datasets":[{"dataset":"contacts","transport":"bundle"}]}' --json
ocmgr migration stage MIGRATION_ID --bundle ./export --dry-run --json
ocmgr migration stage MIGRATION_ID --bundle ./export --json
ocmgr migration run MIGRATION_ID --pages 20 --json
ocmgr migration records MIGRATION_ID --dataset contacts --limit 20 --json
```

CLI JSON files represent complete bounded results (at most 1,000 records).
A truncated or continuation-bearing JSON file is refused. For bulk CLI export,
walk every cursor with the official CLI and write records as JSONL, preserving IDs;
record export completeness in the manifest. OCMGR does not depend on that CLI.

CSV/JSONL files are streamed in 500-record pages. Files must match their manifest
hashes and remain unchanged on resume. Rows without vendor IDs use the immutable manifest hash, filename
and row ordinal, preserving distinct identical-looking events. S3 list fields
use commas; all contact tokens participate in activity joins. API contact IDs
remain separate from token aliases.

Normalized page upload is also available as `migration stage --page-file`,
`POST /v1/migrations/{id}/pages` and `stage_migration_page`. Hosted callers
upload bounded normalized data; they cannot ask the server to read local paths.
Temporary staging expires after 30 days; imported history and page receipts remain.
Erasure clears imported personal snapshots and raw source identifiers. It also clears temporary staged pages throughout that workspace, including later runs that have not yet attributed their records. Receipts and hashed replay tombstones remain. If a run loses an unapplied page to erasure or retention, cancel it, regenerate a completed export and start a new run on the original connection.

## Identity and automation

Imported groupings use unpinned, reversible import links. Emails remain
unverified. Matching a migration identity to a native source always enters
review; the deterministic email shortcut cannot bypass this policy.
Repair groupings through the existing unmerge/split interfaces. A later extract
respects removed links and negative assertions.

```sh
ocmgr merge list --method import --newest --json
ocmgr merge undo LINK_UUID --reason "These accounts belong to different people" --json
ocmgr members explain MEMBER_UUID --json
ocmgr migration resume MIGRATION_UUID --json
```

A run already in `ready` has no further pages to resume; a later export starts a
new run using the original Common Room connection.

History does not send Slack alerts, publish outbound events or request paid
enrichment. Organization assertions remain separate from OCMGR's derived
organizations. Segment memberships are dated snapshots. Aggregate activity
ownership remains attributed to the Common Room contact when the source cannot
identify the underlying account.

## Cutover

Finish extraction first: status must be `ready`. Create the replacement native
connections and routing rules through their existing interfaces, and verify the
connections before ingesting them. A migration plan records the source service
and container identifiers exactly as the report gives them; matching names or
email addresses never establishes an event crosswalk.

Prepare the boundary before any event enters the new native connection.
`liveAfter` is the last instant assigned to Common Room history. Native events
at or before it are suppressed; native events after it can route normally.
Choose it against the observed source coverage and explicitly account for any
gap. Prepared boundaries are immutable because ingestion may already have used
them. They survive cancellation and completion. A native connection can belong
to only one cutover plan.

The following example requires one new forum post in category 7 to reach
`C0SUPPORT`. Add a separate required workflow for each new-member notification
or other critical trigger. The actual native connector event type is required;
a Common Room activity type is not necessarily its equivalent.

```sh
ocmgr connection verify NATIVE_CONNECTION_UUID --json
ocmgr connection verify SLACK_CONNECTION_UUID --json
ocmgr migration cutover MIGRATION_UUID --input '{"action":"prepare","plan":{"sources":[{"connectionId":"NATIVE_CONNECTION_UUID","service":"Discourse","sourceContainer":"SOURCE_PROVIDER_ID","liveAfter":"2026-09-11T12:00:00.000Z"}],"workflows":[{"name":"Support category to Slack","sourceConnectionId":"NATIVE_CONNECTION_UUID","ruleId":"ROUTING_RULE_UUID","eventType":"post_created","categoryId":"7","destinationChannelId":"C0SUPPORT"}]}}' --json
ocmgr ingest NATIVE_CONNECTION_UUID --json
ocmgr migration cutover MIGRATION_UUID --input '{"action":"verify"}' --json
ocmgr migration report MIGRATION_UUID --out cutover-report.json --json
```

Create a representative new event in the source and let the worker route it.
Verification reads successful delivery rows with Slack message IDs, the correct
source, event type, category and channel, after preparation and the current rule
configuration. A failed post, a disabled rule or a synthetic destination test
does not prove the workflow. Source and destination credentials must have a
successful verification within 24 hours. Unsupported triggers cannot be marked
as successful. Decide whether to reconstruct them or change the customer's
explicit workflow requirements before preparing the plan. An export-only
customer may supply an empty workflow list with `noRoutingRequiredReason`.

Confirmed upstream event IDs are deduplicated with the exact upstream URL.
`nativeIdPrefix` optionally supplies a documented prefix such as `post:` when
the native connector uses one. Common Room activity IDs are never assumed to be
upstream IDs. Without a confirmed ID, the date boundary is authoritative and the
report records overlap uncertainty.

Complete only after reviewing all discrepancies. The exact blocker text and a
customer's explanation are the acceptance record; arbitrary or stale blocker
names are refused. Live connection and workflow failures cannot be accepted as
successful.

```sh
ocmgr migration cutover MIGRATION_UUID --input '{"action":"complete","acceptedGaps":[{"gap":"organizations: not extracted","reason":"The customer did not have an organization export and accepts this omission."}]}' --json
```

Use every current blocker that the customer accepts, or an empty list when none
remain. Completion is audited. It does not erase history or authorize automatic
identity merges.

## Reconciliation and recovery

The report includes retrieved/imported/duplicate/rejected/unresolved counters,
source totals, source-change warnings, activity date ranges by provider and
container, omitted datasets (including separate memberships and providers),
declared bundle coverage gaps, source-ID overlap uncertainty, identity review
counts and live delivery evidence. Matching an export's row count does not clear
its declared missing-history warning: that gap requires customer acceptance.
Inline contact label snapshots do not prove complete organization membership
coverage when a separate membership dataset is unavailable. Counts describe this run; source snapshots
from earlier runs remain inspectable through their own IDs.

A contact can be imported while one of its label references remains unresolved,
so unresolved is a relationship count and can overlap imported. Unresolved
source records retain their original assertion. Correct missing input in a new
extract on the original connection; do not change its source workspace or create
a second binding to the same room. The migration connection must be reused so
human repairs and erasure markers continue to apply. If a vendor changes the
primary token after a human correction, newly presented claims stay separate
and the report requires review.

Typed custom fields keep their source definitions. Tags named `team` are skipped with a warning; workspace administration controls
who counts as customer staff.
Segments are dated membership snapshots, not converted dynamic filters.
Organizations with an exact domain match appear as separate Common Room source
assertions beside derived organizations; unmatched source records remain under
`migration records --dataset organizations --include-data`. Reported headcounts
and contact totals never replace OCMGR's derived member count.

Remote uploads use the API's normal request-size bound; send smaller normalized
pages when necessary. The local CLI stage command accepts at most 8 MiB per
page. Provider responses are bounded to 16 MiB. CSV/JSONL extraction holds one
page, and database writes and checkpoints use the same transaction.

## Scale acceptance

Run the full synthetic acceptance against Docker/Postgres:

```sh
OCMGR_MIGRATION_SCALE=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project @ocmgr/engine migration-scale --reporter=dot
```

The 11 September 2026 run imported 100,000 contacts and one million activities
in 2,200 pages of 500 records, taking 879.552 seconds for import and reconciliation.
Peak Node heap was 209.64 MiB and RSS 331.39 MiB. There were no rejected or
unresolved records, outbound events or enrichment jobs. The measured report is
[fixture-migration.summary.json](spike/fixture-migration.summary.json).

This measures the normalized database pipeline with one aggregate identity and
one unverified email per contact, plus ten activities per contact. It does not
measure vendor throughput, a large label catalogue or multiple account claims
per contact. File streaming, account repairs and cutover are exercised by
separate extraction, persistence and cutover tests.

## Source contracts and the pilot

Checked 11 September 2026:
[REST v2](https://api.commonroom.io/docs/api-v2.html),
[MCP](https://www.commonroom.io/docs/using-common-room/mcp-server/),
[official CLI](https://www.commonroom.io/docs/using-common-room/cli/),
[S3 exports](https://www.commonroom.io/docs/using-common-room/reporting-page/exporting-data-with-s3/).
Account entitlement, quotas and historical reach require runtime inspection and
a real-account extraction. MCP wire schemas are not publicly specified; unknown
required tool arguments and unproven workspace identity cause a clear refusal.

## Database schema migrations

Generate schema changes with `pnpm --filter @ocmgr/db db:generate --name NAME`.
Use `db:generate:custom --name NAME` for grants, triggers or a separate online
index step; never allocate migration numbers by hand.

The runner uses the Drizzle journal and ledger, serialises runners with a
session advisory lock, and commits each ordinary migration atomically.
`--> statement-breakpoint` separates statements; it does not disable transactions.
An online index migration must start with `-- ocmgr:no-transaction` on its first
line. Its statements run separately and its ledger entry is written only after
all succeed. Keep schema changes and grants in an earlier transactional file.

Nontransactional migrations must be safe to retry after partial execution.
For a new concurrent index, put `DROP INDEX CONCURRENTLY IF EXISTS` before
`CREATE INDEX CONCURRENTLY`, separated by a breakpoint. This also removes an
invalid index from an interrupted build; `CREATE ... IF NOT EXISTS` alone would
silently keep it. Use this only for the new index, never to replace a constraint.
Run `ocmgr migrate` again after a failure, then `ocmgr doctor --json` to verify.
