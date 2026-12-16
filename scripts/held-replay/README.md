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

`HELD_BENCH_COUNT_ONLY=1` loads `HELD_BENCH_PRIOR` subscribed events and
receipts, leaves the destination disabled, then calls `destinationWithHeld`
three times. It does not seed `HELD_BENCH_EVENTS` or deliver anything. Each
count must equal `prior - attempted`; non-subscribed noise never counts.
Timings include tenant setup and the saved-window lookup, use the ordinary
30-second statement timeout, and add no simulated SQL or HTTP delay.

Count-only knobs (the delivery bench keeps its existing defaults):

| Variable | Default | Meaning |
|---|---|---|
| `HELD_BENCH_PRIOR` | `0` | Subscribed events, each with one prior receipt. |
| `HELD_BENCH_NOISE` | `0` | Additional `activity.created` events without receipts, interleaved with subscribed events across commits and creation time. |
| `HELD_BENCH_SPREAD_HOURS` | `0` | Evenly spread all event creation times over the last `h` hours, with commit sequence in creation-time order. Must be `0 <= h < 72`; zero preserves ordinary insertion timestamps. The destination creation time and hold's `since` cover the spread. Allow room below 72 for fixture loading and diagnostics. |
| `HELD_BENCH_RECEIPT_STATE` | `published` | Prior receipt state: `published` or `cancelled`. |
| `HELD_BENCH_ATTEMPTED` | `0` | Change this many prior receipts to `attempted`; must be between zero and `prior`. Selected evenly across the range, including the oldest, to exercise the oldest-event re-seek when events remain. |
| `HELD_BENCH_COVER` | migrated schema (covering) | Explicit `1` ensures `outbound_events_sink_walk_cover_idx (workspace_id, created_at, id) INCLUDE (topic)` exists and drops the predecessor. Explicit `0` recreates `outbound_events_sink_walk_idx` and drops the cover index in the disposable bench DB. This compares one index against its successor, not two indexes together. |
| `HELD_BENCH_VACUUM` | `0` | `1` runs `VACUUM (ANALYZE) outbound_events, destination_held_deliveries` before timing, to set visibility-map bits. Other fixture tables still get ANALYZE. Zero only analyzes, preserving freshly loaded heap visibility. |

Two million subscribed events plus two million noise events, with sparse
attempts and cancelled receipts over 48 hours, in all four index/visibility
combinations:

```sh
# Predecessor, freshly loaded visibility.
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_COUNT_ONLY=1 HELD_BENCH_PRIOR=2000000 \
  HELD_BENCH_NOISE=2000000 HELD_BENCH_SPREAD_HOURS=48 \
  HELD_BENCH_RECEIPT_STATE=cancelled HELD_BENCH_ATTEMPTED=1000 \
  HELD_BENCH_COVER=0 HELD_BENCH_VACUUM=0 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts

# Covering successor, freshly loaded visibility.
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_COUNT_ONLY=1 HELD_BENCH_PRIOR=2000000 \
  HELD_BENCH_NOISE=2000000 HELD_BENCH_SPREAD_HOURS=48 \
  HELD_BENCH_RECEIPT_STATE=cancelled HELD_BENCH_ATTEMPTED=1000 \
  HELD_BENCH_COVER=1 HELD_BENCH_VACUUM=0 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts

# Predecessor, after VACUUM ANALYZE.
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_COUNT_ONLY=1 HELD_BENCH_PRIOR=2000000 \
  HELD_BENCH_NOISE=2000000 HELD_BENCH_SPREAD_HOURS=48 \
  HELD_BENCH_RECEIPT_STATE=cancelled HELD_BENCH_ATTEMPTED=1000 \
  HELD_BENCH_COVER=0 HELD_BENCH_VACUUM=1 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts

# Covering successor, after VACUUM ANALYZE.
OCMGR_REQUIRE_DOCKER=1 HELD_BENCH_COUNT_ONLY=1 HELD_BENCH_PRIOR=2000000 \
  HELD_BENCH_NOISE=2000000 HELD_BENCH_SPREAD_HOURS=48 \
  HELD_BENCH_RECEIPT_STATE=cancelled HELD_BENCH_ATTEMPTED=1000 \
  HELD_BENCH_COVER=1 HELD_BENCH_VACUUM=1 \
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false packages/events/test/held-replay.bench.ts
```

`HELDCOUNT` prints `prior`, `noise`, `attempted`, `receiptState`, `cover`,
`vacuum`, `spreadHours`, the three exact `counts`, and elapsed `ms` per call.
This mode always prints `HELDCOUNTEXPLAIN`: the new statement captured from
the real count path, then a preserved copy of the old count, each with SQL,
parameters, and `EXPLAIN (ANALYZE, BUFFERS)` under tenant RLS. Only these
explanations get a ten-minute statement timeout so the old query can finish.
`HELDCOUNTPLAN` summarizes each plan's index names and each index-only scan's
`Heap Fetches`, retaining the scan label to distinguish the window count,
attempted receipt probes, and oldest-event re-seek. Inspect the full plans
for buffers and for heap scans without a `Heap Fetches` field.

Both SQL versions use the selected index configuration, including the partial
attempted-receipt index; the old SQL plan is not a reproduction of the old
schema's plan. The count takes the minimum creation time in the same pass
over the window. Only an attempted event at that minimum requires another
seek for the oldest remaining candidate. That seek checks all subscribed
topics together so a missing topic does not cause a separate scan of the
window. `outbound_events_sink_walk_cover_idx` bounds workspace and creation
time and supplies topic without visiting the heap on all-visible pages.
Migration 0358 replaces the predecessor after the concurrent build succeeds.
Drizzle 0.45 cannot represent INCLUDE, so the schema and snapshot retain its
three key columns and the migration SQL adds `INCLUDE (topic)`.
The exact count still visits the matching range; it is not a constant-time
estimate. The target at two million events is under two seconds.

Run the DB-backed plan checks separately (the benchmarks remain opt-in):

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '@ocmgr/events' --project '@ocmgr/engine' \
  packages/events/test/held-plan.test.ts packages/events/test/ledger-retention-plans.test.ts \
  packages/events/test/publications-backfill.test.ts packages/engine/test/sink-receipt-retention-plans.test.ts
```

The full delivery run still supports `HELD_BENCH_EXPLAIN=1` and now analyzes
the loaded data before enabling. Failures print `HELDBENCH_ERROR` before
cleanup; rollback/close failures are reported separately and cannot replace
that original failure. Cleanup failure alone still fails the bench.
