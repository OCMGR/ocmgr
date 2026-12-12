# Manual publish throughput count

This harness is not in normal CI: its filename is `.bench.ts` and only this
explicit config selects it. It uses the test harness's disposable Postgres,
records a backlog of `member.merged` events in one workspace, and runs both
`events.publish_drain` lanes until every event is published. A fake Outpost
client answers each publish after a fixed delay. Do not set `DATABASE_URL` to a
real database.

```sh
OCMGR_REQUIRE_DOCKER=1 PUB_BENCH_EVENTS=2000 PUB_BENCH_TX_DELAY_MS=100 PUB_BENCH_HTTP_MS=25 \
  pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
```

`PUB_BENCH_TX_DELAY_MS` adds a fixed wait before every tenant transaction the
drains open, standing in for the checkout and lock waits of a busy database.
`PUB_BENCH_STMT_DELAY_MS` (default `0`) adds a fixed wait before every query
on a dedicated drain pool, modelling network RTT. This includes transaction
control and tenant role/GUC setup, as well as publication queries. Fixture
creation, seeding and verification use the original pool and are excluded.
Both delays accept nonnegative integer milliseconds; set the transaction delay
to `0` when measuring statement RTT alone. `PUB_BENCH_HTTP_MS` defaults to `25`.

The harness compares received IDs with recorded IDs and requires exactly one
publish per event before printing results. The `PUBBENCH` JSON line reports
`events_per_second`, `transactions_per_event`, and `statements_per_event`
(the drain pool's query calls divided by the event count), plus both database
delays and the HTTP delay. Counts include empty final drain probes and rollbacks.

For comparable results, run each revision with these three settings on the same machine:

```sh
PUB_BENCH_TX_DELAY_MS=0 PUB_BENCH_STMT_DELAY_MS=1 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
PUB_BENCH_TX_DELAY_MS=0 PUB_BENCH_STMT_DELAY_MS=2 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
PUB_BENCH_TX_DELAY_MS=100 PUB_BENCH_STMT_DELAY_MS=0 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
```

Use the same benchmark and config on both revisions. The benchmark skips if
neither Docker nor a disposable `DATABASE_URL` is available. Set
`OCMGR_REQUIRE_DOCKER=1` to require a database. The harness does not model Outpost's own queue or delivery.
