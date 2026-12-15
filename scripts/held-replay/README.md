# Manual held-replay throughput count

This harness is not in normal CI: its filename is `.bench.ts` and only this
explicit config selects it. It uses the test harness's disposable Postgres,
disables one webhook destination, records a backlog of `member.merged` events,
re-enables the destination with `held: deliver`, and runs the `events.held` job
until every held receipt is published. Each follow-up job waits the
`startAfter` delay the job asked pg-boss for. A fake Outpost client answers
each call after a fixed delay. Do not set `DATABASE_URL` to a real database.

```sh
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_EVENTS=2000 HELD_BENCH_STMT_DELAY_MS=1 HELD_BENCH_HTTP_MS=25 HELD_BENCH_HISTORY_MS=60 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts
```

`HELD_BENCH_STMT_DELAY_MS` (default `1`) adds a fixed wait before every query
on the job's own pool, modelling the database round trip.
`HELD_BENCH_HTTP_MS` (default `25`) is the delay of an ordinary Outpost call
(publish, destination get or list). `HELD_BENCH_HISTORY_MS` (default `60`) is
the delay of a delivery-history read, which the destination view and the
per-page attempted check make.

The harness requires exactly one publish per held event before it prints
results. The `HELDBENCH` JSON line reports `events_per_second`,
`http_calls_per_event` and `statements_per_event`.

## Recording cost on a large hold

The second harness records a large held window without delivering it. It
disables the destination, records `HELD_RECORD_EVENTS` events (default
`100000`), and runs held pages until each event has a receipt.
`HELD_RECORD_EARLIER` (default `0`) first records events stamped two hours
before the window, which no page should read.

```sh
OCMGR_REQUIRE_DOCKER=1 HELD_RECORD_EVENTS=100000 HELD_RECORD_EARLIER=100000 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-record.bench.ts
```

The `HELDRECORD` JSON line reports `first_100_ms_per_page` and
`last_100_ms_per_page`. The two values must stay close: a page must not get
slower as the hold grows.

## Delivery with millions of published receipts

`HELD_BENCH_PRIOR` (default `0`) bulk-loads earlier events in the same window,
200 events per commit, and already-published receipts for the same hold. The
hold's recording floor is advanced past those commits before the new
`HELD_BENCH_EVENTS` events (default `2000`) are written. Loading uses SQL
`generate_series`, outside the timer; the touched tables are then analyzed.
Compare the default run above with:

```sh
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_PRIOR=2000000 HELD_BENCH_EVENTS=2000 HELD_BENCH_EXPLAIN=1 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts
```

The `HELDBENCH` line also reports `prior` and `ms_per_page: { mean, p95 }`.
Page timing spans the initial hold read through the resolution update, including
SQL and fake HTTP waits but excluding the follow-up job's scheduled delay.
Throughput includes those scheduled delays, as before. Statement counts include
transaction and tenant setup on the job pool, excluding loading and diagnostics.

`HELD_BENCH_EXPLAIN=1` captures actual SQL and parameters on the job pool. After
delivery it refreshes statistics and prints `HELDEXPLAIN` with
`EXPLAIN (ANALYZE, BUFFERS)` for each observed statement shape, keeping the last
parameters for each shape and pending state. This covers recording, pending
ranges, aliases, receipt claims and updates, locked payload reads, unsettled
checks and resolution. It uses the app role and tenant RLS; each statement is
isolated by a savepoint and any writes are rolled back. These are final-size
plans: pending reads are empty and terminal-state guards may reject updates.
Only branches exercised by this run are captured (ordinary deliver does not
exercise capped erasure delivery or recovery).

## One huge recording commit

`HELD_RECORD_ONE_COMMIT` (default `0`, disabled) overrides `HELD_RECORD_EVENTS`
and bulk-loads that many events in a single commit. For example:

```sh
OCMGR_REQUIRE_DOCKER=1 HELD_RECORD_ONE_COMMIT=200000 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-record.bench.ts
```

Compare `first_100_ms_per_page` with `last_100_ms_per_page` in `HELDRECORD`.
Both groups contain recording pages; extra empty tail pages are excluded.
The values should stay close. This is a manual comparison, not a timing gate.

During rolling upgrades, a page inside a commit stores the exact position in
`recording_seq`, `recorded_through_created_at` and `recording_id`. The previous
worker only reads `recorded_through_seq` and `recorded_through_id`. These mark
the completed prefix, so switching worker versions can repeat a partial commit
without skipping events. Existing receipt IDs prevent duplicate inserts.

The normal regression test explains the real query under RLS with both many
small commits and one 6,000-event commit. It requires the commit-created index
and rejects sorting events before the per-commit limit:

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/events' packages/events/test/held-plan.test.ts packages/events/test/held.test.ts
```


## Exact held count at size

`HELD_BENCH_COUNT_ONLY=1` stops after loading `HELD_BENCH_PRIOR` published
receipts and their events and analyzing the touched tables. It leaves the
destination disabled, calls `destinationWithHeld` three times, and prints
`HELDCOUNT` with `prior`, the three exact `counts`, and elapsed `ms` for each
call. It does not seed `HELD_BENCH_EVENTS` or deliver anything. These timings
include tenant setup and the saved-window lookup, use the ordinary 30-second
statement timeout, and add no simulated SQL or HTTP delay.

```sh
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_PRIOR=1000000 HELD_BENCH_COUNT_ONLY=1 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts

OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_PRIOR=2000000 HELD_BENCH_COUNT_ONLY=1 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts
```

This mode always prints `HELDCOUNTEXPLAIN`: the new statement captured from
the real count path, then a preserved copy of the old count, each with SQL,
parameters, and `EXPLAIN (ANALYZE, BUFFERS)` under tenant RLS. Only these
explanations get a ten-minute statement timeout so the old query can finish.
Both plans use the migrated schema, including the partial attempted-receipt
index; the old SQL plan is not a reproduction of the old schema's plan. No VACUUM is added to
make index-only scans look better: inspect heap fetches as well as buffers.
The count takes the minimum creation time in the same pass over the window.
Only an attempted event at that minimum requires another seek for the oldest
remaining candidate. That seek checks all subscribed topics together so a
missing topic does not cause a separate scan of the window. The existing
`outbound_events_sink_walk_idx` bounds workspace and creation time.
The new exact count still visits the matching range; it is not a constant-time
estimate. The target at two million events is under two seconds.

The full delivery run still supports `HELD_BENCH_EXPLAIN=1` and now analyzes
the loaded data before enabling. Failures print `HELDBENCH_ERROR` before
cleanup; rollback/close failures are reported separately and cannot replace
that original failure. Cleanup failure alone still fails the bench.
