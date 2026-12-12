# Count event publication work

This opt-in harness is outside normal CI. It needs a migrated, disposable local
OCMGR database with `pg_stat_statements` preloaded, a database administrator login
for statistics, and the compose `events` profile (Outpost, Redis and RabbitMQ).
It creates a new workspace, records 400 events, creates one native `*` destination
and drains the real pg-boss jobs. It creates no Common Room subscription. The mix
is equal `member.created`, `member.updated`, `member.merged` and `member.redacted`.
There is no schema migration or replacement queue implementation.

Use the existing [events setup](../events.md) to configure the compose profile,
including the Outpost database role. For an already initialized local stack:

```sh
docker compose -f deploy/docker-compose.yml --profile events up -d
pnpm -r --filter '@ocmgr/cli...' build
```

Supply these environment variables through your normal local environment setup;
the harness never prints their values:

- `DATABASE_URL`: the migrated application's **isolated measurement database**.
- `EVENTS_COUNT_ADMIN_URL`: an administrator connection to that same database,
  allowed to install/reset `pg_stat_statements` and inspect pg-boss/statistics.
- `OUTPOST_URL` and `OUTPOST_API_KEY`: the running compose delivery API.
- `EVENTS_COUNT_WEBHOOK_URL`: a successful webhook receiver reachable from Outpost
  and permitted by its delivery egress policy. Keep the receiver constant between
  runs; it should discard these synthetic payloads and return 2xx promptly.

Stop app/worker processes that use the measurement database; keep the delivery
services running. Use a fresh measurement database for each sample, migrated by
the corresponding checkout, and the same Outpost version and receiver. Do not
run this against production. `--isolated-database` acknowledges that the harness
resets `pg_stat_statements` **for the measurement database**, not the whole cluster.
It retains its workspace, events and uniquely named pg-boss schema for inspection.
Dispose of the measurement database through your normal local fixture procedure.

Run the *same harness file* against either checkout's built packages. No harness
changes need to be backported to main:

```sh
node /path/to/branch/scripts/perf/events-publish-count.mjs \
  --repo /path/to/main --events 400 --isolated-database > /tmp/events-main.json
node /path/to/branch/scripts/perf/events-publish-count.mjs \
  --repo /path/to/branch --events 400 --isolated-database > /tmp/events-branch.json
```

Build each checkout narrowly first and change the database environment between
samples. The harness discovers `events.publish_batch` when present; on main the
same sweep enqueues individual `events.publish` jobs. Any failed/retried job,
timeout or mismatch in the final published count invalidates the sample.

The JSON reports the revision, topic mix, workspace and queue schema, totals and
per-published-event figures, plus backlog throughput:

- **`xact_commit`** is the database-wide `pg_stat_database` delta. It includes
  queue bookkeeping/polling and, if Outpost shares that database, its work too.
  It is not an exact tenant-only count. Fixture sessions are closed before the
  baseline; publishing sessions close before the final sample to flush stats.
  Bootstrap polling/statistics timing can introduce small noise; repeat samples.
- **`tenantTransactions`** is an exact count of successful `db.tenant` callbacks
  inside the measured window, provided separately to identify the batching gain.
  It includes the page claim and MCP housekeeping, not just chunk commits.
- **`publishPathStatements`** sums `pg_stat_statements.calls` for statements
  referencing `outbound_events`, `outbound_publications`, `workspace_settings`, `mcp_subscriptions` or
  `mcp_event_deliveries`. It excludes observer queries and queue SQL. BEGIN,
  COMMIT, role/GUC setup and unrelated worker statements are not in this sum.
  Per-query IDs/counts are retained; SQL text and bind values are not printed.
- **`pgBossJobRows`** counts every job in the isolated queue schema, including
  sweep/MCP maintenance jobs; the output breaks these down by name and state.
- **`outpostHttpCalls`** counts actual SDK fetch requests to the configured API
  origin, including retries, grouped by method/path without tenant IDs. This is
  transport instrumentation, not an estimate from events. It excludes Outpost's
  subsequent receiver deliveries, which run in another process.

Observer queue polls share one read-only READ COMMITTED transaction and do not
add commits to the measured window. Final fixture validation runs after the
measurements. No measurements are claimed until this harness is run with the
real services; fill ADR 0017's comparison table from those samples.


## Compare a 5,000-row backlog

Use the same prerequisites and fresh isolated database procedure above. Build
both checkouts first, run the branch's harness against each checkout, and change
the database environment between samples. Keep the service topology and receiver
constant. The harness selects the workspace-discovery API when the checkout has
it; older main uses its existing event-page API.

```sh
node /path/to/branch/scripts/perf/events-publish-count.mjs \
  --repo /path/to/main --events 5000 --timeout-seconds 1800 \
  --isolated-database > /tmp/events-main-5000.json
node /path/to/branch/scripts/perf/events-publish-count.mjs \
  --repo /path/to/branch --events 5000 --timeout-seconds 1800 \
  --isolated-database > /tmp/events-drains-5000.json
```

`throughput.publishedEventsPerSecond` divides the validated published count by
wall time from enqueueing the initial sweep to the last event's `published_at`.
The timestamp is written from this harness process's worker clock, the same
clock used for the start. This includes idle gaps between jobs, page turnover
and sweep re-arms; it is not a rate calculated only while slots are busy. It
excludes subsequent empty-sweep/MCP housekeeping and shutdown. The endpoint is
the timestamp assigned by the final result transaction, just before its commit,
not the time a destination received the event. `throughput.elapsedSeconds`
reports the denominator. Counting metrics retain their existing full-drain window.
The timeout is configurable (default 1,800 seconds) so main's slow backlog runs
are not cut off at the old three-minute limit.

Only the initial sweep is explicitly enqueued: each revision must sustain its
own backlog processing (main's re-arms or the branch's drain lanes). No cron
schedule is added to the measurement, avoiding an extra independent chain on
main. Label this one-sweep harness topology when comparing with the Fly cells,
which also ran cron. Repeat samples under the same load; use the JSON's revision
and throughput to fill the new ADR row, without replacing the historical Fly
observations or the earlier 400-event count measurements.
