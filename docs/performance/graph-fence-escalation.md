# Investigating graph-fence escalation

The 2026-12-15 Fly t1 load cell reported short exclusive `inbound.commit`
holds but long acquisition waits. A queued exclusive advisory lock prevents
new shared holders passing it. `datum.inbound.fence_escalations` now counts
`members_busy`, `membership_changed`, `segment_definition` and `deadlock`,
with `connector.kind`. The debug diagnostic includes the connection kind and
reason; it contains no receipt payload. Count one escalation, not every try.

For ordinary generic/GitHub/Slack webhooks, `segment_definition` is the leading
code-based hypothesis, not a measured attribution. Segment refresh, pending
clearing, and broken-filter recovery markers require this escalation even
without incoming labels. Membership changes must survive two shared retries;
deadlocks require SQLSTATE 40P01. Paid-piece local member-busy escalation does
not apply to these webhooks. The job's repeated member-busy deferrals can still
start an exclusive attempt; those count as `members_busy` too.

Inbound commits, piece polls, presence syncs and escalated shared backfill
batches try the exclusive fence without waiting. Failed tries roll back the
whole tenant transaction before jittered backoff (50 ms base, doubling, capped
at 2 seconds). The acquisition retry budget is 10 seconds, including elapsed
attempt time; pool or other lock acquisition can still take longer. Budget
exhaustion throws `IngestFenceBusyError`, leaving inbound receipts received,
undispatched and eligible for recovery. The inbound job rejects to pg-boss's
normal backoff. Retries re-read state under fresh locks; durable effects and
receipt status still commit together, and dispatch acknowledgement remains
separate. Worker signals are checked before and after the commit callback, so
an attempt observed stopped rolls back rather than committing stale work.

Blocking semantics remain for CSV/Slack upload savepoints inside the caller's
transaction, synchronous backfills without deferred derivation, and the final
GitHub organisation-membership evidence page (which rebuilds organisations).
Manual activity receipts processed through inbound use the new bounded path.
Other explicit exclusive operations and `backgroundGraphFence`'s existing
one-minute starvation fallback are unchanged.

## Shared holders

`refreshDerivedProfiles` now processes 25 dirty roots per transaction instead
of 200. Its existing job commits and schedules a successor when work remains.
The derived writer mutex, merge-root locking and xmin-conditional dirty clears
are unchanged. Organisation derivation, company snapshots/recounts, saved-set
evaluation, coworker/segment work and enrichment eligibility all run inside
that transaction. Enrichment provider I/O runs elsewhere. This reduces work
per hold, not a hard time bound: a single company recount can touch many more
members. The unchanged five-second coalescing delay also reduces peak drain
throughput; measure backlog age alongside fence hold time.

Backfill proposal (not implemented): lower `BACKFILL_COMMIT_ROWS` from 1,000
to about 250 for the already-splittable deferred pages. Provider fetch/mapping
already happens before the graph fence. The fence covers member/connection
locks, ingest, blocking-key rebuild, golden profiles, durable effects and the
final cursor/store checkpoint. Those reads and writes need a consistent graph;
moving the fence later would need a wider correctness change. Preserve
identity groups, activity ordering, page-fact dependencies, partial dispatch
receipts, and final-only cursor advancement. Mixed activity/fact pages, a single
large identity, manual/dry-run pages and final GitHub evidence remain unsplit.
Use the existing sub-batch replay tests, then compare hold p95 and throughput;
a lower soft limit alone cannot remove every long tail.

## Database verification

Run with Docker/Postgres available (not run in the restricted agent session):

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/engine (integration)' packages/engine/test/ingest-fence.test.ts packages/engine/test/profile-derived-fence.test.ts packages/engine/test/import-fence.test.ts
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/engine (integration)' packages/engine/test/backfill-subbatch.test.ts packages/engine/test/backfill-profile-refresh.test.ts packages/engine/test/piece-store-fence.test.ts packages/engine/test/piece-poll-health.test.ts packages/engine/test/presence-poll.test.ts packages/engine/test/inbound-replay-resume.test.ts
```

The new tests cover shared acquisitions passing an exclusive retry, exhausted
receipts remaining runnable and replaying without duplicate graph writes,
and 25-member derived commits with rollback recovery. Unit tests cover all
four reasons, bounded backoff, stopped attempts and pg-boss failure propagation.
