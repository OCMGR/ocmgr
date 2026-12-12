# Manual sink throughput count

Run on macOS or Linux with Node 22, Docker, pnpm and `/usr/bin/time`. This harness
is not in normal CI: its filename is `.bench.ts` and only this explicit config
selects it. It uses the test harness's disposable Postgres 17 container, creates
a fresh graph database and a separate `bench_members` warehouse table there,
and removes the database afterward. Do not set `DATABASE_URL` to a real database.
It installs the reviewed Postgres piece into `local/sink-bench-pieces` (network
access on the first run).

In each checkout, with dependencies installed:

```sh
pnpm -r --filter '@ocmgr/engine...' build
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=100 pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

Use the same Node version, row count, machine and piece pin for each revision.
Warm the cache once, then record three runs. Each member has one upsert.
Four fetch slots deliver batches of up to 100 rows.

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

Compare process starts, CPU seconds and graph fence acquisitions per successful
row. Capture the revision IDs and row count with each result.

## A busy database

`SINK_BENCH_TX_DELAY_MS` adds a fixed wait to every tenant transaction the
deliveries open, before the transaction starts, standing in for the checkout and
lock waits a busy database adds. The handle reports a pool of 16 (four gate
slots), and `SINK_BENCH_PIECES_ONLY=1`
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

With 400 rows, a constraint rejects members 1, 101, 201 and 301. Expect 396
successful deliveries and four terminal failures after six attempts.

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
worker failure classes and peak outstanding leases sampled before each retry.
Isolated retries should hold at most four leases per process. Successful
children still supply CPU measurements; failed/unsampled children invalidate CPU
results. Failure/slow experiments explicitly set `valid_throughput: false`.

The harness runs up to 30 drained rounds and advances persisted backoff between
rounds, preserving real wall time within each round. It fails if any unintended
row fails, any row remains pending, or warehouse contents disagree with receipts.
Use `piece_outcomes`, `logged_failure_classes_by_path` and `logged_failure_classes`
to distinguish piece failure, timeout and admission failures.

A separate ambiguous-end probe delays only the first warehouse statement beyond
the piece's 30-second timeout. The target sequence survives rollback, so later
calls can succeed; no rows are deliberately invalid in this mode:

```sh
OCMGR_REQUIRE_DOCKER=1 SINK_BENCH_ROWS=400 SINK_BENCH_FAILURE=timeout-once pnpm exec vitest run --config scripts/sink-throughput/config.ts
```

All 400 rows must eventually be sent. Inspect `piece_outcomes` and
`logged_failure_classes` to see whether the child timeout or a server rejection
won the race. The ambiguous keyed upsert may repeat.
