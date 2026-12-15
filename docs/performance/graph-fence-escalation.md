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
batches normally try the exclusive fence without waiting. Failed tries roll
back the whole tenant transaction before jittered backoff (50 ms base,
doubling, capped at 2 seconds). `ingestTransaction.exclusiveFenceBudgetMs`
defaults to 10 seconds for prepared backfill and piece pages. `ingest.inbound`
uses 1 second to release its scarce worker slot promptly. These budgets include
elapsed attempt time; pool or other lock acquisition can still take longer.

Budget exhaustion throws `IngestFenceBusyError`. The inbound job handles it as
a successful deferral: set `nextAttemptAt`, re-enqueue with jittered 1–5 second
`startAfter`, preserve `busyDeferrals` (and therefore exclusive mode), and count
`datum.inbound.busy.deferrals{level="fence"}`. It neither consumes pg-boss retries
nor logs a job error. Singleton promotion retains the highest member, capacity
and fence counters if a sweep wins the pending slot. A lost enqueue remains
recoverable by `inbound.sweep`.

Queued backfill pages defer for 1–5 seconds without spending a provider retry.
Already committed batches remain durable and the cursor stays at the last
complete page. A stopped inbound worker leaves recovery to the sweep.
Piece polls similarly update their exact poll clock and return successfully;
automatic presence polls preserve their checkpoint and health, updating only
`nextPollAt` if the source revision and exact poll clock still match. Their
normal sweeps resume them; they do not fail or dead-letter for fence pressure.
Manual presence sync still returns the retryable error to its caller.

Inbound tracks `fenceDeferrals` independently of member contention, capped at
64. After eight fence deferrals, its next exclusive acquisition takes one
blocking turn with `SET LOCAL lock_timeout = '1s'`. A graph-acquisition 55P03
rolls back and defers through the same path, without another blocking turn
inside that job. Success restores the prior timeout before graph writes.
This bounds the convoy caused by each queue turn to one second; it does not
guarantee progress against sustained long shared holders. Shorter shared
holds are the real cure for starvation. Lock order remains vault, graph, member.

During a rolling upgrade, older inbound workers reject the new `fenceDeferrals`
field because their payload schema is strict. Drain old `ingest.inbound` and
`piece.inbound` workers before starting new consumers to avoid dead letters.
If versions overlap, the receipt stays undispatched and the sweep can recover
it after its retry deadline, with a fresh deferral count.

Retries re-read state under fresh locks; durable effects and receipt status
still commit together, and dispatch acknowledgement remains separate. Receipts
stay undispatched on exhaustion. Worker signals are checked before and after
the commit callback, so an attempt observed stopped rolls back rather than
committing stale work. Deferral writes and retries use the job's tenant handle,
preserving its attempt fence.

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
members. The five-second debounce applies to the first send after new dirty rows.
Productive chunks with remaining work enqueue with `startAfter: 0`. If a fresh
dirty mark has already queued a delayed successor, the runner advances that
job in place. Failed jobs retain their retry backoff. Busy chunks still request
a jittered delay. This releases the fence between chunks without adding five
seconds per 25 members. Measure backlog age alongside hold time.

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

Matcher follow-up (not implemented): investigate `match.batch` chunking. In
the load cell at 40/s, it held the shared graph fence for a mean of 1.4 seconds
and p95 of 10.8 seconds. Smaller committed chunks could shorten those holds;
check matcher consistency and replay semantics before changing transaction
boundaries, then compare hold time and drain throughput.

Lock-wait follow-up (not implemented): fence holders were observed waiting on
the per-member advisory lock `20261130` and on row/tuple locks. Those waits
stretch shared fence holds even when the graph work itself is short. The
per-member lock must **not** move ahead of the fence: ADR 0053 requires
vault -> graph fence -> matcher lock -> member rows. Reversing that order
risks deadlocks. The cure is shorter work under the fence; investigate smaller
transactions while preserving this lock order.

## Database verification

Run with Docker/Postgres available:

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/engine (integration)' packages/engine/test/ingest-fence.test.ts packages/engine/test/profile-derived-fence.test.ts packages/engine/test/import-fence.test.ts packages/engine/test/inbound-queue.test.ts
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/engine (integration)' packages/engine/test/backfill-subbatch.test.ts packages/engine/test/backfill-profile-refresh.test.ts packages/engine/test/piece-store-fence.test.ts packages/engine/test/piece-poll-health.test.ts packages/engine/test/presence-poll.test.ts packages/engine/test/inbound-replay-resume.test.ts
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/jobs' packages/jobs/test/inbound-deferral-lookup.test.ts
```

The new tests cover shared acquisitions passing an exclusive retry, exhausted
receipts remaining runnable and replaying without duplicate graph writes,
one-second starvation waits leaving no queued exclusive lock behind, and
25-member derived commits with immediate continuation and rollback recovery.
Unit tests cover all four reasons, per-queue budgets, timeout restoration,
stopped attempts, successful deferral metrics and piece/presence poll recovery.
