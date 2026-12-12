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

For P4, run each revision with these three settings on the same machine:

```sh
PUB_BENCH_TX_DELAY_MS=0 PUB_BENCH_STMT_DELAY_MS=1 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
PUB_BENCH_TX_DELAY_MS=0 PUB_BENCH_STMT_DELAY_MS=2 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
PUB_BENCH_TX_DELAY_MS=100 PUB_BENCH_STMT_DELAY_MS=0 PUB_BENCH_HTTP_MS=40 pnpm exec vitest run --config scripts/publish-throughput/config.ts --silent=false
```

For before numbers, copy this README, `scripts/publish-throughput/config.ts`
and `packages/events/test/publish-throughput.bench.ts` unchanged onto the base
revision. These files do not depend on the set-based publisher. Without Docker
(or a disposable `DATABASE_URL`) the bench skips; set `OCMGR_REQUIRE_DOCKER=1`
to require a database. The harness does not model Outpost's own queue or delivery.

## P4 measurements

Measured on the maintainer's Mac with 2,000 events and HTTP delay 40 ms.
Before is `origin/main` with the Step A bench files; after is the P4 publisher
with `PUBLICATION_SLOTS = 32`. The other database delay is zero in each row.

| Database delay | Before events/s | After events/s | Before statements/event | After statements/event |
|---|---:|---:|---:|---:|
| Statement 1 ms | 183.4 | 437.1 | 3.70 | 0.66 |
| Statement 2 ms | 129.9 | 410.9 | Not reported | Not reported |
| Transaction 100 ms | 73.3 | 100.6 | 3.70 | 0.70 |

The measured gains are 2.38x at statement 1 ms and 3.16x at statement 2 ms:
the spec's 3x target is met at 2 ms, but not at 1 ms. Statements/event includes
transaction control and tenant setup; the prescribed transaction boundaries
have a steady-state floor of 21/32 = 0.65625, above the spec's 0.5 target.

With no database delay, the measured ceiling was 513 events/s at HTTP 40 ms
and 2,002 events/s at HTTP 0 ms. A local experiment with 64 slots reached
732 events/s at statement 1 ms and 493 events/s at statement 2 ms (HTTP 40 ms).
That experiment is not part of this change: `PUBLICATION_SLOTS` remains 32.

The fairness test emits `PUBFAIR` with `large_at_small_completion`,
`large_total`, `small_done_ms` and `large_done_ms`. Both elapsed times start
immediately before the test enqueues its sweep and end at the respective
workspace's final fake publish (10th small, 5,000th large), excluding fixture
and worker setup. The existing small-workspace completion bound remains
fewer than 3,000 large-workspace publishes.
