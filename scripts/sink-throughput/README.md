# Manual sink throughput count

Run on macOS or Linux with Node 22, Docker, pnpm and `/usr/bin/time`. This harness
is not in normal CI: its filename is `.bench.ts` and only this explicit config
selects it. It uses the test harness's disposable Postgres 17 container, creates
a fresh graph database and a separate `bench_members` warehouse table there,
and removes the database afterward. Do not set `DATABASE_URL` to a real database.
It installs the reviewed Postgres piece into `local/sink-bench-pieces` (network
access on the first run). No Fly machine or existing sink is used.

In each checkout, with dependencies installed:

```sh
pnpm -r --filter '@ocmgr/engine...' build
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=100 pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

For the before/after comparison, copy this README, `config.ts`, `process-counts.ts`, and
`packages/engine/test/sink-throughput.bench.ts` to the same paths on main. Use
the same Node version, row count, computer and piece pin in both checkouts.
Run once to warm installation/caches, then record three runs for each revision.
The same numbered member/event IDs are used; each member has exactly one upsert,
so optional coalescing cannot improve this result. Before A the harness drives
four single-job slots; with A it drives four fetch slots of up to 100, through
`sync.deliver`'s real batch hook, claims, rendering, pinned piece and completion.
There is no enqueue load generator or arbitrary fill delay.

The final JSON prints actual piece process starts and user + system CPU seconds
of piece children, both total and per **successfully delivered row**. It wraps
only measured runner spawns in POSIX `time -p`, preserving the runner's result
pipes and using a process group for cancellation. Installation, graph setup and
host CPU are outside the counts. POSIX time rounds each child's CPU to hundredths
of a second; use enough rows and report all repeats rather than excessive decimal
precision. Child failure, retry, missing CPU samples, incomplete receipts or a
wrong warehouse row count fails the run instead of reporting an improvement.

Only the local disposable target has TLS disabled in this harness's invocation
seam; production mappings and their TLS checks stay unchanged. The real pinned
piece executes every generated SQL statement. The harness does not model remote
network latency, webhook ingest throughput or a production queue backlog.

Evidence to attach: revision IDs, machine and Node version, row count, three JSON
outputs per revision, **piece process starts and pieces CPU seconds per delivered
row, before and after**. Results remain pending until run outside the sandbox.

Graph fencing is counted from successful hold telemetry (once per transaction),
only during measured deliveries. JSON includes shared/exclusive totals and counts
per delivered row. Copy the same harness onto main, `36d636648` and the fix:
expect two exclusive acquisitions per ordinary successful row before the fix,
two shared afterward. This does not measure contention or ingest throughput;
compare Fly wait/hold histograms separately. Setup/teardown fences are excluded.

## A busy database

`SINK_BENCH_TX_DELAY_MS` adds a fixed wait to every tenant transaction the
deliveries open, before the transaction starts, standing in for the checkout and
lock waits a busy database adds. The handle reports a pool of 16 (four gate
slots), as the large-tier cell's pieces worker had; `SINK_BENCH_PIECES_ONLY=1`
runs `sync.deliver` as a `--queues pieces` worker does. The JSON adds
`delivery_transactions` and `delivery_transactions_per_delivered_row`.

```sh
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_TX_DELAY_MS=100 pnpm exec vitest run --config scripts/sink-throughput/config.ts --silent=false
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_TX_DELAY_MS=100 SINK_BENCH_PIECES_ONLY=1 pnpm exec vitest run --config scripts/sink-throughput/config.ts --silent=false
```

Each row here has one upsert and nothing else pending, so this measures the
claimable path only. Rows a fetch can answer without a claim (coalesced, leased,
held, not yet due) need only the shared classification read per workspace.
The engine's admission test checks that no additional claim transaction opens.

## Concurrent failure reproduction

Use the same copied harness on main, `36d636648` and the fix. With 400 rows there
are four concurrent 100-row fetches on the batching revisions. A target CHECK
constraint rejects member numbers 1, 101, 201 and 301; the pinned piece reports
its actual unstructured failure. Each failed first batch should isolate retries:
396 sent, four failed at six attempts. On main only those four ever fail a call.

```sh
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_FAILURE=constraint pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

To add real target latency and expose leases held behind other calls, set a
statement-level Postgres sleep (milliseconds, 0–20000). It runs inside the actual
piece slot, once per statement, not once per row. This can take many minutes:

```sh
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_FAILURE=constraint SINK_BENCH_DELAY_MS=2000 pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

JSON reports status/attempt distributions, deferred jobs, piece outcome classes,
worker failure classes (absent on old revisions), and peak outstanding leases
sampled before each retry invocation. After the fix, isolated retries should hold
at most four leases per process; before it, a retry fetch can hold 100. Successful
children still supply CPU measurements; failed/unsampled children invalidate CPU
results. Failure/slow experiments explicitly set `valid_throughput: false`.

The harness runs up to 30 drained rounds and advances persisted backoff between
rounds, preserving real wall time within each round. It fails if any unintended
row fails, any row remains pending, or warehouse contents disagree with receipts.
It does not simulate crashes, another process writing the target, or prove the
cause of the Fly failures. Use the new worker `failure_class` and stored error to
distinguish core SQLSTATE from `piece:failed`, `piece:timeout` and admission.
The pinned Postgres piece still hides server SQLSTATE behind `piece:failed`;
changing that pre-existing adapter boundary is outside this branch.

A separate ambiguous-end probe delays only the first warehouse statement beyond
the piece's 30-second timeout. The target sequence survives rollback, so later
calls can succeed; no rows are deliberately invalid in this mode:

```sh
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_FAILURE=timeout-once pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

All 400 rows must eventually be sent. Inspect `piece_outcomes` and
`logged_failure_classes` to see whether the child timeout or a server rejection
won the race. The ambiguous keyed upsert may repeat. This is an injected fault,
not evidence that the historical Fly failures had the same cause.


### Terminal failure classification

The constraint run on `595e5bd38` logged four `unknown` classes in
`sink: delivery handler failed`, one per bad row's final attempt. The original
invocation was already classified as `piece:failed`; `runDelivery` discarded that
metadata when it threw a plain Error for the terminal outcome. The fix carries
the existing class through a typed job error. It does not infer SQLSTATE from
the pinned Postgres piece's text, change retries or classify unrelated exceptions
as piece failures.

The harness now prints `logged_failure_classes_by_path` and
`unclassified_failures`. On batching revisions it requires every invocation,
handler and settlement failure log to have a known closed class. In constraint
mode the terminal handler must log one `piece:failed` per bad row; observed piece
failure and capacity outcomes must also have corresponding classified logs.
With the reported run's identical outcomes, the four additional handler logs
become `piece:failed` (424 total), with zero `unknown`. Capacity counts depend on
timing and need not remain 21. Existing attempt, receipt and warehouse-row
assertions still run. Older main without the batch hook retains its original
measurement-only logging behavior.
