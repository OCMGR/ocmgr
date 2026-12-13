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
  pnpm exec vitest run --config scripts/held-replay/config.ts --silent=false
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
