# Inspect the drain claim plan

This opt-in script runs outside CI, against a disposable local **Postgres 17**
database migrated by this branch. It needs no Outpost or HTTP listener. Stop
workers for the database: the script deliberately creates eligible events.
It retains one synthetic workspace and 25,000 event rows; discard the disposable
database afterwards. Do not point it at application data.

Use the existing counting harness's connection variables: `DATABASE_URL` for
normal application/system roles and `EVENTS_COUNT_ADMIN_URL` for table-owner
`ANALYZE` access, both pointing to that same database. Follow the database setup
in [the counting harness](events-publish-count.md); no pg_stat_statements setup
is needed here. The script checks Postgres's major version and verifies a unique
workspace marker through both connections.

```sh
pnpm -r --filter '@ocmgr/cli...' build
node scripts/perf/drain-claim-explain.mjs \
  --repo "$PWD" --isolated-database > /tmp/drain-claim-explain.json
```

It measures the **same workspace** three times:

1. Seed 5,000 clean, eligible rows, analyze the tables, and explain the select.
2. Add 20,000 older rows ahead of that unchanged backlog: 10,000 permanently
   stopped below the attempt limit and 10,000 exhausted at the limit without a
   stop marker. Both retain claim provenance and have no owner. Analyze again
   and explain the same select.
3. Claim the first full page of eligible rows, then explain the second select
   using the last returned row's `(created_at, id)` cursor. Release the temporary claims
   in that same transaction. No attempt is spent and no claim remains owned.
   Only the second select is timed in this sample; it should filter about zero
   terminal rows because its index seek starts past the older prefix.

The script registers delivery through the normal API and reads the stored,
immutable cutoff; it never overwrites it. That cutoff is at least workspace
creation, even if delivery was available earlier. Synthetic recording times are
distinct and ordered within each population, derived from that stored cutoff
with a one-second margin for JavaScript's loss of sub-millisecond precision.
The older population ends before the clean backlog starts, and every row is
after the delivery cutoff. All three cases should return
`EVENTS_PUBLISH_BATCH_SIZE` rows (currently 32).
The script checks fixture counts and that clean rows remain unowned/unattempted.
The extra rows still occupy the pending index because neither publication
label is set. They are not in `outbound_publications_claimable_idx` (publication-state expand),
which the claim reads, so case 2 should now filter about zero rows as well.
Before that index it read all 20,000 (ADR 0017, "Claimable index").

`selectPublishDrain` is the query builder called by `claimPublishDrain` itself.
The script imports that builder from the built branch and embeds its SQL in
`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` inside `db.tenant`, with the ordinary
application role, RLS, workspace GUC and timeout. There is no copied predicate.
It uses the builder’s default page limit (`EVENTS_PUBLISH_BATCH_SIZE`), oldest-first
ordering and `FOR UPDATE SKIP LOCKED`.
`ANALYZE` executes that select and acquires row locks until the transaction ends;
the first two samples do not claim rows. The third performs a real first claim
before explaining the second select, then releases it; no sample spends attempts.
Cursor timestamps retain Postgres microseconds as text, with UUIDs breaking ties.
Table-owner statistics maintenance is separate from tenant-scoped fixture writes
and measurement reads.

Each JSON sample includes the exact SQL and bind parameters, the complete
Postgres plan, and a flattened view of node types, relation/index names, loops,
returned/filtered/rechecked rows and buffer counters. `reportedRowsExamined` on
scan nodes is `(returned + filtered + rechecked) × loops`. It is an estimate from
Postgres's reported per-loop averages, not a physical index-entry count. Do not
sum this value across plan levels; likewise, parent buffer counts include their
children. The raw plan retains other counters and conditions for inspection.

The run does not force scan types, clear caches, vacuum, create indexes or apply
migrations. These are sequential, recently seeded/analyzed samples, not cold-cache
latency benchmarks. Repeat with fresh disposable databases and retain revision,
server version, plans and machine-load context. No plan or buffer threshold here
is a CI gate. The bound that is checked lives in
`packages/engine/test/recovery-performance.test.ts`, under
`pnpm ci:local performance`.
