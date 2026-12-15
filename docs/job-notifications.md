# Job notifications and commit latency

Job insertion never calls `pg_notify`. A transaction that writes and notifies
holds PostgreSQL's global NOTIFY commit lock across its WAL flush. Instead,
producers return the names of notify-enabled queues with accepted jobs whose
`start_after <= now()`. After COMMIT, the process waker sends a standalone
`select pg_notify($1, $2)` through pg-boss's pool. This notify-only transaction
has no assigned xid and no writing transaction's WAL flush to wait for.

`OCMGR_JOB_NOTIFY_COALESCE_MS` defaults to 100 milliseconds. Each process sends
at most one wake per queue per interval, isolated by database connection target
and pg-boss schema. The first wake is immediate. Commits within its interval
request one trailing wake, because a worker may have fetched before those
later jobs committed. Zero requests one wake per queue per commit, still in
a separate autocommit statement. Identical queue requests in one transaction
share a commit-hook key. Shutdown sends any pending trailing wakes immediately
and waits for in-flight sends before closing the pool. Handles sharing a pending
wake flush it only once.

`datum.jobs.notify_sent` counts successful sends. `datum.jobs.notify_coalesced`
counts requests folded into an already pending trailing wake. Both use the
existing `queue` label. Failures are logged without SQL or connection strings
and swallowed; polling remains the recovery path.

## Producer paths

- `packages/jobs/src/enqueue-many.ts`: cross-queue inserts return wake names.
- `patches/pg-boss@12.30.0.patch`: native `send` (including delayed, throttled and
  debounced sends), `insert`, `update`, both `upsert` branches and `flow` return
  wake metadata instead of notifying from write statements. Event fan-out and
  `createBatchEnqueuer` use these native paths. Flow inserts return wake metadata
  for runnable, unblocked roots in the same statement that verifies the insert
  count. The listener still wakes one worker and cascades as before.
- `sendInbound` uses native send for new jobs. Its deferral promotion only moves
  a deadline later and never emitted notifications.
- `packages/db/src/drill.ts` has an unrelated standalone LISTEN/NOTIFY probe.
  It does not insert jobs and stays unchanged.

The opted-in application queues are `ingest.inbound`, `profile.derived`,
`profile.recompute`, `match.identity` and `events.publish_batch`. Queue defaults
and scheduling remain authoritative; future jobs and rejected singleton
inserts do not request wakes.

## Commit hooks

`afterTransactionCommit(tx, callback, key?)` registers best-effort work on the
managed outer transaction used by both `db.tenant` and the system handle. It
runs only after successful COMMIT and release of an owned checkout. BEGIN,
body, COMMIT and deadline failures discard callbacks. A transaction still
aborted after a caught SQL error also discards callbacks. Asynchronous callbacks
run in the background and their failures are logged without error details.
A caller-owned leased connection remains leased, but has committed. Register on the outer transaction
when using savepoints: a rolled-back savepoint may leave a harmless wake.

The existing `afterTenantCommit` is for work in a new tenant transaction; it is
not used for notifications. Unknown transaction adapters remain polling-only
and log a warning rather than guessing when they commit. For a custom pg-boss
adapter on a managed transaction, bind its hook explicitly:

```ts
await system.transaction(async (tx) => {
  const db = {
    ...fromDrizzle(tx, sql),
    afterCommit: (work: () => void, key?: string) =>
      afterTransactionCommit(tx, work, key),
  };
  await boss.send('queue.name', payload, { db });
});
```

pg-boss's own `withTransaction` accumulates callbacks until COMMIT. Its default
pool executor calls them immediately after the autocommit statement resolves.
The application installs the same process waker for every Worker/enqueue-only
handle. Standalone pg-boss users retain a notify-only autocommit fallback.

## Verify and benchmark

Run without Postgres:

```sh
pnpm exec vitest run --project '@ocmgr/jobs (unit)' --project '@ocmgr/db (unit)'
```

With Docker available, or a test `DATABASE_URL` configured:

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/jobs (integration)' packages/jobs/test/notify.test.ts packages/jobs/test/enqueue-many.test.ts packages/jobs/test/enqueue-batch.test.ts packages/jobs/test/pgboss-wake-one.test.ts packages/jobs/test/worker.test.ts
```

The separate-connection LISTEN test holds an enqueue transaction open, checks
silence, commits and expects one notification. It also checks rollback,
scheduling, disabled queues, all native producer forms and the xid-free wake.

This benchmark is opt-in and is not part of CI's performance selection:

```sh
DATABASE_PERFORMANCE_BENCHMARK=1 OCMGR_REQUIRE_DOCKER=1 JOB_NOTIFY_BENCH_ITERATIONS=100 JOB_NOTIFY_BENCH_COMMIT_DELAY_US=10000 pnpm exec vitest run --project '@ocmgr/jobs (integration)' packages/jobs/test/notify-benchmark.test.ts
```

It creates a disposable fixture database, keeps a separate LISTEN connection
open, and runs 32 concurrent transaction
loops, one immediate job per transaction, comparing the former inline NOTIFY
with post-commit coalescing. It prints commits, elapsed seconds, commits/s, notification counts and the
actual server fsync settings. Both use `synchronous_commit=on`, `commit_siblings=0` and
the configured `commit_delay` in microseconds. Set the delay to zero for a
baseline. For the latency comparison, set `DATABASE_URL` to a disposable PostgreSQL 17
server with `fsync=on`; use disk-backed storage to measure real fsync costs.
The default harness uses tmpfs with `fsync=off`, so its run is only a no-fsync
baseline and prints a warning that `commit_delay` is ineffective. The benchmark
sets `synchronous_commit=on` in both cases. `commit_delay` models added commit
delay, not slow storage. No throughput threshold gates CI.
