# Publication state cutover: one-release compatibility

Release B of PR 551 keeps `outbound_events` as the event body ledger and moves current
publication reads and writes to `outbound_publications`. This replaces the earlier
single-transaction backfill and the assumption that a one-hour publish deduplication
window was enough to protect copied old job owners.

## Temporary objects and later contract

Retain these for this release, then remove them in a generated contract migration
only after every old binary and its executing jobs have retired:

- `outbound_publication_legacy_update` on `outbound_events` and its function
  `forward_legacy_outbound_publication()`. It forwards explicit legacy updates of
  attempts, owner, heartbeat, completion, unpublished/stopped state and error text.
  Its upsert can also fill a row before the backfill reaches it. Body-change
  evidence is preserved, including historical NULL; a marker-only correction
  after the upsert handles the narrow first-attempt trigger. That correction
  cannot invoke either the legacy bridge or the first-attempt trigger.
  The narrow first-attempt trigger also preserves an existing true marker if an
  old claim has restored its still-zero legacy attempt count after erasure.
  The guard migration replaces the forward with a non-destructive version,
  because legacy state goes stale once Release B writes only the narrow table:
  a terminal narrow row (published, stopped or unpublished) is never changed by
  a legacy update, a legacy claim never takes over a narrow claim held by
  another job (it only raises attempts), a legacy completion still forwards, and
  attempts never decrease. The database function survives a code rollback.
- `outbound_first_delivery_body` and `outbound_changed_delivery_body` on
  `outbound_events`. They still record old attempts and payload erasure. Keep
  `track_outbound_delivery_body()`: the narrow table still uses that function.
- The legacy `attempts`, `publish_job_id`, `publish_claimed_at`, `published_at`,
  `unpublished_at`, `publish_stopped_at`, `last_error`, `delivery_body_changed`
  and generated `status` columns, together with dependent checks. Current code
  does not write legacy publication state; old binaries and retained marker
  triggers may still write it during the compatibility release.

The contract must name the actual earlier deployed SHA/tag on its
`-- ocmgr:contract-after <release> <why>` line. This release drops no columns,
functions, views or triggers; no speculative contract marker is added. Only the
four redundant, non-unique publication indexes on the body table are removed,
concurrently, after completeness is established. Keep the insert initializer,
narrow erasure trigger, forced RLS, grants and body-before-state locking.

New publishers perform no legacy body updates and invoke no compatibility
trigger. There is no narrow-to-legacy state writer and therefore no trigger loop.
The bridge runs as its invoker: the old app role already has the necessary
SELECT/INSERT/UPDATE grants, and both tables enforce the same tenant RLS. The
redactor needs no broad publication INSERT or UPDATE grant; payload erasure invokes
the existing narrow erasure trigger using its column-scoped grants.

## Migration execution and recovery

Release A (`0327_outbound_publications_expand.sql`) installs the table, view,
insert/forward/erasure triggers and durable ops progress. Its worker job
`events.publications_backfill` copies 1,000 rows per transaction in `(created_at,
id)` order, with at least twice the batch duration resting, and ten-second slices.
It remains available in B, including startup/sweep recovery and progress reporting.

Release B's generated `0331_outbound_publications_guard.sql` first checks every
workspace's durable completion receipt. Missing progress on a nonempty workspace
fails even when every row is mirrored: missing evidence is not completion. Missing
progress on an empty workspace is recorded complete, so fresh installs pass without
needing a worker before migration. An existing incomplete receipt always fails.
Check `get_ops_status` → `publicationsBackfill` or `ocmgr jobs status --json` and
let Release A's `events.publications_backfill` finish before retrying B.

The guard enumerates workspaces as the restricted sweeper, then uses the migration
owner with an explicit workspace context under FORCE RLS. A per-workspace
`NOT EXISTS` anti-join projects only event IDs against publication `(workspace_id,
id)` keys under default planner settings (a parallel hash anti join, 0.7 s at
2.7M rows in one workspace). There is no payload scan to verify completeness.
Only missing IDs cause full state reads, locked body before state with NOWAIT.
At most 10,000 rows across the entire database can be topped up; an extra witness
fails and rolls back all repairs. Conflicts preserve newer publication state.
Repaired workspaces are checked again. No bulk copy runs in the release command.

`0332_outbound_publication_index_cutover.sql` separately drops the four redundant
legacy indexes concurrently, with `-- ocmgr:no-transaction`. No table, trigger,
view or column is removed. The guard is atomic; the index drops are retryable.
Completeness still costs an index walk, and concurrent drops may wait on old
transactions, but deploy no longer copies historical payload/state at scale.

## Rolling back from B to A

A code rollback keeps the database. Old binaries read legacy publication state,
which Release B stopped writing, so they treat events B already published as
pending and publish them again; Outpost's event-id deduplication absorbs only
those inside its window. The non-destructive forward keeps the narrow table
correct either way. Before starting Release A workers after B has run, stop
the workers and copy narrow state back to the ledger, one workspace at a time:

```sql
update outbound_events e set attempts = p.attempts, publish_job_id = p.publish_job_id,
  publish_claimed_at = p.publish_claimed_at, published_at = p.published_at,
  unpublished_at = p.unpublished_at, publish_stopped_at = p.publish_stopped_at,
  last_error = p.last_error
from outbound_publications p
where p.workspace_id = e.workspace_id and p.id = e.id
  and (e.attempts, e.published_at, e.unpublished_at, e.publish_stopped_at)
    is distinct from (p.attempts, p.published_at, p.unpublished_at, p.publish_stopped_at);
update outbound_events e set delivery_body_changed = true
from outbound_publications p
where p.workspace_id = e.workspace_id and p.id = e.id
  and p.delivery_body_changed is true and e.delivery_body_changed is not true;
```

Run both statements in one transaction as the migration owner, with
`app.workspace_id` set (FORCE RLS) and the workers stopped. The first fires the
forward trigger, which leaves terminal narrow rows unchanged. It also fires the
legacy first-attempt trigger, which can set the legacy body-change marker to
false for an event B attempted and an erasure then changed. The second,
marker-only statement restores that evidence afterwards, including rows where
only the marker differs; Release A's retry guard reads it, so skipping it would
let a retry resend a pre-erasure payload. It cannot go in the first SET, because
the trigger overwrites it there.
