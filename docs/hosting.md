# Hosting OCMGR on Render

## Isolated pieces worker

Raw piece subprocesses share one admission slot per Node process across polling,
webhooks, sink writes and setup calls. At most eight callers wait, in FIFO order.
A running child's slot is released only after it closes and its temporary directory
is removed. First-party adapters that do not spawn a piece are outside this
subprocess limit.

An admitted child keeps its own deadline: 300 seconds for a recipe or HubSpot read,
90 for a HubSpot read during a webhook, 30 for a sink write, 10 for a raw trigger
run and 60 otherwise. A job makes many calls (a Sheets upsert four, a HubSpot page
up to 26), so the admission budget belongs to the job, and a call past it is refused
even when the slot is free:

| Caller | No call admitted after | Why |
| --- | --- | --- |
| Polling and backfill jobs | 540 seconds | The job expires at 900; this leaves the longest read and the commit. |
| Webhook jobs | 180 seconds | The job expires at 300. |
| Sink deliveries | 85 seconds | A write must finish inside the 120-second lease, or a reclaim could append a second row. |
| Setup calls | 80 seconds per call | No job or lease to fit inside. |

A hung read therefore still holds the slot for up to five minutes, and shorter
budgets behind it are refused. The read's deadline was kept rather than shortened
because no vendor's slowest legitimate page has been measured. Under sustained
contention a many-call page can be refused repeatedly and restart from the same
cursor, without error or lost data, until the worker has room.

A refusal is reported as local worker capacity, never as a vendor rate limit, and
costs nothing: no sink attempt, no backfill rate-limit deferral, no `error` status.
Durable work comes back 30 to 60 seconds later, with jitter. A connection or sink
verify returns `retryable: true` and changes nothing it had recorded.

On SIGTERM a worker, or `serve --embedded-worker`, cancels its piece calls before
anything else. A waiter leaves
the queue at once and a running child is killed, keeping the slot until it has
closed; a sink write gets 15 seconds to finish first. The call ends as a typed
cancellation, deferred the way capacity is: no failed delivery, no spent sink
attempt, no `error` status, and no claim about credentials or capacity. The work
comes back 30 to 60 seconds later on whichever worker is then running. A sink write
killed after those 15 seconds may have reached the vendor, so it counts as ambiguous
and is retried under the same delivery identity, as a timed-out write is. Native
connector reads and routing are not cancelled; they run on, up to the 30 seconds
pg-boss waits before failing and retrying what is left. That leaves 15 seconds of
Fly's 45-second `kill_timeout` to close. Render's `maxShutdownDelaySeconds` and
compose's `stop_grace_period` are 45 seconds too.

The same signal stops a job starting an OAuth refresh or waiting for one, routing
included, and the job defers as `busy`, recording nothing. A refresh already at its
provider is left to finish and save: it ends within its fifteen-second deadline, inside
those 30 seconds.

The default child heap is 128 MB, but this is **not a total RSS limit**. The host,
Node native allocations, buffers and queued payloads need additional memory.
The slot prevents concurrent child heaps from multiplying across independent
queues; it does not guarantee that any particular container size cannot run out
of memory. Check machine OOM events and both partition canaries after increasing
capacity, and keep the deployment configuration consistent with any emergency
machine resize.


For hosted installations, run a second instance of the same image with
`ocmgr worker --queues pieces` and run the ordinary worker with
`ocmgr worker --queues core`. The API uses `serve` without `--embedded-worker`.
The pieces partition consumes only `piece.poll`, `piece.sweep`,
`piece.backfill`, `piece.inbound` and `piece.canary`. It can enqueue matching/routing work for
the core worker without executing those jobs itself.

Give both workers database access and the master keys needed to read workspace
credentials; exclude Slack, Polar, Outpost and backup credentials from the pieces
worker's environment. Set `OCMGR_PIECES_IMAGE_ONLY=1` on hosted API and worker
processes. The runner receives only the selected source credential, never those
operator variables. Apply a container memory limit as well as the per-call heap
limit. Approved piece fetch calls obey the [private-network egress policy](#private-network-egress)
(`OCMGR_EGRESS_PRIVATE`, denied by default when hosted); raw SDK pieces are refused
under deny, while arbitrary hostile JavaScript is not yet
confined — see ADR 0028. Piece installs
refuse a package without its reviewed lockfile; `OCMGR_PIECES_UNLOCKED=1` is the
logged, terminal-only escape hatch described in [pieces.md](pieces.md#reviewing-dependency-locks).
Self-host compose retains its single embedded worker with the default `all` partition.

Run **one** process that consumes the pieces partition (a `pieces` worker or an
`all` worker, not both) while a Google Sheets sink is enabled. The Sheets sink
paces each connection's requests in the worker's memory, fifty a minute against
Google's sixty, so a second process consuming `sync.*` spends a second fifty and
Google's 429s then spend delivery attempts ([sinks.md](sinks.md#google-sheets),
CF-bcrfpzcp).

`sync.deliver` on the pieces partition fetches up to 100 already runnable jobs
per slot (four local slots), retaining delivery-ID singleton keys and database
group concurrency of one per sink/subject. Compatible Postgres, Snowflake and
BigQuery upserts share a warehouse statement; there is no timer to fill a batch.
Each delivery retains its own claim, attempt count, lease, receipt and completion.
Due, unleased, never-attempted member/organisation warehouse upserts with no copy
evidence may be superseded by the latest pending state, retaining skipped rows
with a reason; coalescing never passes a redact, merge or dissolve.
CRM, S3 and cleanup calls remain individual. An expired admission refunds the
attempt; ambiguous writes retain the existing retry/copy-evidence rules. A proven
atomic rollback falls back to individual calls under the same claims, without
spending another attempt. Shutdown still gives dispatched pieces fifteen seconds
of grace. See ADR 0031 for proof and ordering boundaries.
Previously attempted warehouse rows and individual CRM, Sheets, S3, analytics
and non-upsert deliveries share four slots
per process across fetches. They wait before claiming and leave the warehouse
readiness barrier at classification, so a CRM backlog cannot delay its flush.

Every delivery transaction waits at one gate per process first, where waiting
holds no connection: a quarter of the pool (at least four), or half on a worker
started with `--queues pieces`, which has little else to give its pool to.
Each fetch classifies its rows in one transaction per workspace. Final rows,
live leases, held deliveries and future retries need no additional claim
transaction. Warehouse upserts for the same sink share verification and
credential reads while their claims see the same connection row version.
A connection change during the fetch starts a fresh lookup, so the batcher
can group each write with the correct credentials and target.

### Partition liveness

Core completes `system.canary`; pieces completes `piece.canary`. The default
`all` worker completes both. Backfill admission checks the destination's completed
canary in pg-boss, with the existing 15-minute freshness limit. A running core
worker cannot admit a pieces backfill, or vice versa. Pieces backfills still need
core for subsequent matching and routing.

On first boot, wait for the first five-minute cron canary to complete before
retrying a `no_worker` result. Starting a process or an enqueue-only handle does
not establish liveness. A recently stopped worker can still pass admission until
its last completion ages out. Old workers that only emit `system.canary` do not
establish pieces liveness; upgrade the pieces worker before retrying.

Check both partitions from an instance shell:

```sh
ocmgr jobs ls --queue system.canary --state completed --json
ocmgr jobs ls --queue piece.canary --state completed --json
```

Each required partition should have a `completedAt` within 15 minutes. An empty
list means no completion is retained. For `no_worker`, start the partition named
in the response (`ocmgr worker --queues core` or `ocmgr worker --queues pieces`),
then repeat the check after the next cron tick. A self-host operator can instead
run synchronous `ocmgr ingest <connectionId>`.

`/healthz?deep=1` and `ocmgr jobs status --json` report `queue_stuck` for either stale
canary, including with an embedded worker. `canaryAgeSeconds` still means core;
the reasons name a stale pieces canary. Missing completions alone do not fail
health, preserving startup grace and core-only installs. Runnable jobs waiting
more than 30 minutes still fail health. A green health response is therefore
not proof that either partition is ready to accept backfills. See
ADR 0003.

A canary proves a worker takes jobs, not that the jobs it takes succeed: it
needs no credential, so it still completes while every poll fails on a credential.
So `/v1/ops`, `ocmgr jobs status --json` and
the deep health body also report `queue_failing` when a queue has at least three
dead letters in the last hour and fewer completions than dead letters
(`failingQueues`, whose `keys` is the number of connections on `piece.poll`), or
when a canary has missed two runs. It answers HTTP 200 and pages nobody. A quiet
instance has no dead letters, and one bad connection among healthy ones is
outnumbered; `ocmgr jobs ls --dead` lists what is failing. Dead letters lag the
failure: a poll takes about a quarter of an hour to exhaust its retries.

### Upgrading with more than one process

Migrate before replacing workers, so a new image's enum values and columns
exist before any process on it writes them. On Fly the core worker app runs
`migrate` as its release command; Compose migrates in its app entrypoint. What a migration cannot do is
teach a worker still on the previous image about them, and while a deploy
rolls, the API, the core worker and the pieces worker can be on different
releases for minutes. Upgrade in this order:

1. **The workers first, then the API.** Replace the core and pieces workers
   (scale the old ones to zero, or let the platform replace them) before the
   API, so that nothing a new API enqueues waits on an old worker.
2. **Drain before a release that adds a run kind or an inbound adapter**, as
   `poll` and `push` did: a worker on an image older than both rejected a page
   payload carrying `poll: true` (the strict payload was dead-lettered immediately and the next
   scheduled run resumed it as a backfill), and routed a `push` receipt to the
   native webhook path, which failed it as "Not an authenticated native
   delivery". Both were transient: the receipt replays (`ocmgr inbound replay
   <id>`), and the walk is labelled history rather than live.

From this release on the previous image tolerates the next such addition
rather than failing it (CF-ryeabhhj): a page payload flag it does not know is
dropped, and every such flag is one whose absence means history; an inbound
receipt with an adapter it does not know is left untouched, neither failed nor
dispatched, logged once per process (`inbound: delivery adapter unknown to this
release`), and handed to an upgraded worker by the next minute's recovery
sweep; a run kind it does not know is history to tag routing and is billed as a
walk. Check after the roll that nothing was left behind:

```sh
ocmgr inbound list --status received --json
```

An empty list, or one whose entries are younger than a minute, is a finished
roll. The self-host compose stack is one container and has no mixed window.


**Backfill queue keys during an upgrade.** When upgrading from an image that
used the submitted UUID spelling as its backfill key, use lowercase workspace
and connection UUIDs with old producers. Gracefully stop the old backfill
workers so active pages settle before their replacements start. After an
interrupted shutdown, allow pg-boss supervision to expire any remaining
mixed-case leases. This query should return no rows before the new workers
consume backfills.

```sql
SELECT name, id FROM pgboss.job
WHERE name IN ('ingest.backfill_page', 'piece.backfill')
  AND state = 'active' AND singleton_key <> lower(singleton_key);
```

At startup each consuming worker normalises the keys of pending pages in its
queue. A deferred page keeps its job ID and deadline, including a monthly
allowance reset. If an old producer submits another mixed-case request during
the rollout, gracefully restart the affected worker to reconcile that queue.
Once the consuming workers are upgraded, retry backfill dead letters from the
new image. The retry uses the original page receipt to recover routing,
matching and the continuation.

The hosted shape (ADR 0011): Render, Frankfurt, from one Blueprint —
[`deploy/render.yaml`](../deploy/render.yaml), which declares an API, core and
pieces workers, and managed Postgres with point-in-time recovery. The API and
core worker share an environment group; the pieces worker gets explicit variables.

It is the same image the self-host stack runs. `deploy/docker-compose.yml` and
this file build the identical `Dockerfile`, whose entrypoint is `ocmgr`, so
every command in `AGENTS.md` works in both places; only the wrapper differs.
That is deliberate and it is the exit plan: the hosted stack is the compose file
plus a `DATABASE_URL`, so moving between vendors is a day of work rather than
a rewrite. **The hosted target is Fly**: web, a core worker with the data volume and a
pieces worker, built once and deployed with the same digest. A cell is this
complete instance with its own database, master keys and public URL (ADR 0049).
OCMGR's Fly configuration, database layout and runbooks live in its private
operations repository; nothing in this repository needs them to self-host.
The Render Blueprint in `deploy/render.yaml` was the first choice and is still
validated in CI, but a bug in Render's Blueprint feature blocked the deploy on
2026-09-13 and the move was made rather than worked around.
[Leaving a vendor](#leaving-render) is the runbook either way.

If you want to run this on a machine you own instead, stop here and read
[setup.md](setup.md) — the compose stack and `deploy/droplet/install.sh` are the
supported path, and nothing in the product is better on Render.

---

### Before upgrading: rotate short webhook secrets

From the release that added it (CF-dhgjcbuw, CF-swvsfmwo), a webhook secret
carried in a URL must be at least 32 characters. The gateway answers a
delivery that carries a shorter one with `404`, before anything is stored.
That covers:

- a piece connection that receives webhooks (HubSpot, Calendly, Typeform);
- a generic source with `"signature":{"algorithm":"none"}`, whose URL secret is
  its only proof;
- the secret URL (`/webhooks/generic/<id>/<secret>`) of a signed generic
  source. Its signed deliveries to `/webhooks/generic/<id>` keep working with
  a shorter, vendor-issued key; only a vendor using the secret URL is refused.

Before upgrading, rotate every such secret:

```sh
ocmgr connection update <connectionId> --secret secret=$(openssl rand -hex 32) --json
```

Then give the vendor the new URL. Calendly and Typeform connections
re-subscribe to it on their next poll (within a minute, on a running worker);
HubSpot and every generic source need it set by hand in the vendor's settings.
What is refused before then is recovered differently:

- a piece connection can be read again: run `ocmgr ingest <connectionId>` after
  rotating;
- a generic source is push-only, so a refused delivery cannot be re-read. Only
  the vendor's own retry, or a re-send from the vendor, brings it back.

After the upgrade, `ocmgr setup status --json` lists a connection still holding
a short secret under `warnings`, and the first refused delivery marks the
connection's last verify as failed with the same message.

### Upgrading past the 2026-10-04 bug sweep

Four connector changes in that release (three apply only to what is read after
it; Vanilla verification applies to every account since the 2026-10-05 matcher
round), and one routing rule shape goes quiet: read [the connector upgrade
notes](connectors.md#upgrading-past-the-2026-10-04-bug-sweep) (Vanilla and
Slack-export verification, offset-less dates in re-imported files, Discourse
personal messages and Flarum private discussions already stored) and
[routing's](routing.md#when-it-does-not-work) `channel_is_a_person` note before
upgrading.

### Upgrading past the 2026-10-05 matcher round

That release changes how some values are keyed for matching: handle stems
(`antonio` and `pixelio` keep their endings; `jsmith-io`, `the_jsmith` and the
camelCased `TheJSmith` lose the affix), names in scripts that write vowels as
marks (Devanagari, Thai, Tamil, kana) and pointed Hebrew and Arabic, URL keys
(an address typed into a website field, `twitter.com/#!/alice`) and wrapped
email addresses. Blocking keys and their counts are stored, and a count read
from keys in the old form makes a common value look rare.

So every stored key row now carries the version of the forms that wrote it
(`identity_keys.key_version`, migration 0167; NULL on rows an older release
wrote). A workspace with any row not at the current version is **behind**, and
the version travels with the rows: a `restore --decisions` that lays an hourly
archive over an older nightly, or a rollback that lets an older release write
keys again, leaves the workspace behind rather than looking current.

What happens after the upgrade, per workspace, with no operator step:

- The first core worker to start (`ocmgr worker`, or `serve
  --embedded-worker`) enqueues one `keys.rebuild` job for every workspace that
  is behind. A `match.identity` job that finds its workspace behind enqueues it
  too.
- `keys.rebuild` walks the workspace's identities in pages of 2,000, each page
  its own short transaction that holds the workspace's graph fence only while
  that page's keys are rewritten, with the key counts moved page by page. Memory
  is one page whatever the workspace's size, and a merge, a review decision or
  a backfill page in the workspace waits at most one page. One walk per
  workspace runs at a time across all workers. A walk stopped gracefully
  (a deploy, `docker compose down`) is retried at once; one whose worker died
  outright (out of memory, a crash, a lost host) stops sending its heartbeat
  and is retried within about a minute. Either way the retry starts again and
  skips what was already done.
- **Matching in that workspace pauses until the walk finishes.** Each
  `match.identity` job **parks** instead of scoring keys in the old forms: it
  sends itself once more, flagged, to start in 30 to 60 minutes, and the walk
  brings every parked match of its workspace forward the moment it finishes
  (spread over a few minutes, not all at once). Nothing polls meanwhile: one
  parked job row per waiting match, however long the walk takes. Nothing is
  lost and no attempt is spent; a walk that never finishes leaves each parked
  match to look again on its own after its 30 to 60 minutes. Ingest, routing, profiles and every read keep
  working. `ocmgr match` and `ocmgr spike` rebuild the same way, inline,
  before they score. `ocmgr match --dry-run` cannot rebuild (each page would
  commit), so on a workspace that is behind it refuses (exit 4, `DATABASE`)
  unless `--allow-stale-keys` is passed, in which case it scores the stale
  keys as they are and says so with `keysBehind: true`.

The walk ends by re-counting every key value (`identity_key_counts`) in
batches of 50,000 under the same fence, and the workspace counts as behind
until it has. Before this release only a terminal `ocmgr match` or `spike`
refreshed those counts, so a workspace matched only through the queue may
reach the upgrade with them empty or stale; the re-count is what repairs
them. From then on every key write moves them. `ocmgr match --all` refreshes
them in full as well, and is the manual repair if they are ever in doubt.

The cost, measured on a 150,000-identity workspace (750,000 observations, 1.39
million keys, its counts empty as a queue-only workspace's would be) against
a local Postgres 17, with the worker's heap capped at 256 MB as on a 512 MB
machine: 128 seconds for the whole walk and re-count, a peak of 180 MB
resident (94 MB of heap), and the graph fence held for 1.2 seconds a page at
the median and 2.5 at most, so a merge or a backfill page beside it waited
2.4 seconds at worst. It scales with the workspace: just under a second per
thousand identities. Watch it with:

```sh
ocmgr jobs status --json | jq .keys      # behind, staleKeys of totalKeys
ocmgr jobs ls --queue keys.rebuild --json
```

`.keys.behind` turns `false` when the walk has finished, and the deferred
matches run on their next wait.

One sink shape waits for a setting. A Postgres or Snowflake connection whose
members sink and organisation sink both write to one custom `table` keeps
delivering the members sink, and holds the organisation sink's deliveries
(pending, nothing lost) until `organisations_table` is set on the connection and
the organisation sink is verified again: see [warehouse target
configuration](sinks.md#warehouse-target-configuration).

### Upgrading past the 2026-10-05 event-log order (migrations 0161 and 0162)

`GET /v1/events` (`list_events`, `ocmgr events list`) now pages in the order
the log was committed in (ADR 0017, docs/events.md). Two things change for a
poller:

- **A `cursor` issued before the upgrade is refused** with `USAGE` ("cursor is
  not one this endpoint issued"). Do **not** restart from `after=0`: that
  returns the whole log again. Read the newest event's position with one
  newest-first page, `GET /v1/events?limit=1` (its `events[0].position`). The
  events recorded between the poller's last pre-upgrade read and that position
  are behind it, so bridge them first: read newest first with `since=<the last
  occurredAt the poller processed>`, following `nextCursor`, until the events
  are ones it already has; then continue with `after=<that position>`. An event
  recorded in that gap with an older `occurredAt` is not reachable by `since`;
  a poller that cannot miss one replays from `after=0` and deduplicates on `id`
  (docs/events.md).
- **`since` is a time filter, not a cursor.** A poller that still remembers the
  newest `occurredAt` and passes it as `since` keeps skipping late-recorded
  events, silently, as it did before; move it to `after`.

Commits that record events in one workspace now take a per-workspace lock for
the tail of the commit. A workspace writing many small event transactions at
once shows it in `pg_stat_activity` as `wait_event_type = 'Lock'` and
`wait_event = 'advisory'`; that is the event log's commit order, not a stuck
query.

A failed upgrade is slow to report on the compose stack: the app's health check
allows a ten-minute `start_period` so a long online migration is not killed,
and `deploy/droplet/install.sh` waits up to ten minutes (300 tries, two seconds
apart) for `/healthz`, so a release that cannot start takes about ten minutes to
say so. `docker compose -f deploy/docker-compose.yml logs app` shows why sooner.

### When a migration is waiting for a reader

`ocmgr migrate`, `db:migrate` and the app container's migrate-before-serve
entrypoint use the same DDL lock policy. Each ordinary statement gets a
**2-second `lock_timeout`**, with at most **five retries** after the first
attempt. The pauses are 250 ms, 500 ms, 1 s, 2 s and 2 s. These are fixed runner
constants, independent of the container's `OCMGR_MIGRATE_ATTEMPTS` restart
budget. A transactional migration shares one retry budget; each online
statement has its own. There is no new execution-time limit on a statement that has its locks.

A long `pg_dump`, `match --all` or analyst query can delay an `ALTER TABLE`.
Readers and writers arriving behind that queued ALTER are now released when
its lock wait times out, instead of being stalled behind it for the long
reader's remaining lifetime. They can still wait up to the short timeout per
lock attempt; locks a DDL statement has successfully acquired last until its
transaction commits or rolls back.

On a lock timeout the runner logs `Migration <journal timestamp> statement <n>:
lock timeout; retry <n>/5 in <delay>ms` to stderr, without the SQL or its data.
`docker compose -f deploy/docker-compose.yml logs app` shows these messages
while startup waits. Ordinary migrations roll back the whole transaction
before the pause, releasing even locks acquired by earlier statements, then
replay it atomically. If the retries run out, the migration fails without a
completion entry; resolve the long-running transaction and run `ocmgr migrate`
again. The container's existing whole-run retries still apply.

`-- ocmgr:no-transaction` migrations keep their committed batches: only the
failed statement is retried. **Concurrent index CREATE, DROP and REINDEX
statements run with `lock_timeout = 0`**, because waiting for old transactions
is part of those operations and cancelling a build can leave an invalid index.
They are not automatically retried by this policy; the shipped online
migrations' DROP/CREATE pairs recover interrupted builds on the next run.
The prior session timeout is restored afterwards. Replica serialization by
advisory lock is unchanged and is outside the DDL retry policy.

## What the Blueprint declares

| Resource | What it is | Plan |
|---|---|---|
| `ocmgr-api` | `ocmgr serve --host 0.0.0.0 --port 3000` | web, Starter, one instance |
| `ocmgr-worker` | `ocmgr worker --queues core`, including `system.canary` | worker, Starter, one instance |
| `ocmgr-pieces-worker` | `ocmgr worker --queues pieces`, including `piece.canary` | worker, Starter, one instance |
| `ocmgr` | managed Postgres 17, `ipAllowList: []` | `basic-1gb` |
| `ocmgr` (group) | every variable the code reads | — |

`starter` and `basic-1gb` are Render's legacy plan names — the current
identifiers are `0.5c-512mb` and `0.5c-1g` — and their compute-plans page says
the legacy spellings stay valid in Blueprints and the API. They are kept because
they are the names on the invoice. `OCMGR_RENDER_SCHEMA=1 pnpm exec vitest run
test/render-schema.test.ts` validates the Blueprint against Render's published
schema; run it before changing the Blueprint, so if that ever stops being true
it fails there rather than on a deploy.

Connector credential policy applies to both the API and every worker:

| Environment variable | Default | Meaning |
|---|---|---|
| `OCMGR_ENV_CREDENTIALS` | `0` | Served requests and jobs use vault credentials only. Set `1` only on a single-tenant instance to allow connector environment fallbacks. CLI commands and stdio MCP retain their local fallback. |
| `OCMGR_EGRESS_PRIVATE` | `doctor --init` writes `deny`; when unset, `deny` with `OCMGR_HOSTED=1`, otherwise `allow`; the events image treats anything but `allow` as `deny` | Under `deny`, every outbound call to a tenant-chosen URL refuses private, loopback, link-local and metadata destinations ([private-network egress](#private-network-egress)), and the events image delivers through its egress proxy. `allow` lifts both; it is not a hosted setting. |
| `OCMGR_QUEUE_DESTINATIONS` | follows `OCMGR_EGRESS_PRIVATE`: `allow` under `allow`, `deny` under `deny` | Whether queue destination types (RabbitMQ, SQS, Kinesis, Service Bus, Pub/Sub, Kafka) are offered, created, enabled and retried on every surface, the hosted Destinations screen included (`list_destination_types` answers `webhooksOnly: false`). Queue transports open their own connections, which the delivery egress proxy cannot see, so `allow` under `deny` is an explicit exception that `doctor`'s `egress_private` check reports as a warning. The portal stays refused under `deny`. See [delivery egress policy](events.md#delivery-egress-policy). |
| `OUTPOST_URL` | unset (no delivery) | The delivery service's origin. Under `deny` it is the one private origin the app's events client is admitted to reach, read when `serve` and the worker start; no tenant path can use the admission. Restart both after changing it. |

Store connector secrets with `ocmgr connection create --secret`; never enable
this flag on a multi-tenant host. `ocmgr doctor` warns when connector environment
variables will be ignored or when this flag is enabled with multiple workspaces.

Five things about it are decisions rather than defaults.

**Two services, not one.** Separating API and worker keeps their database pools
independent. Hosted now adds a third service, the isolated pieces worker required
by ADR 0028; do not collapse these services or give pieces the core credentials.
Self-host still supports one app with `serve --embedded-worker`.

One thing changes when you do, and it is worth knowing before a first ingest
rather than during one. `match.identity` and `profile.recompute` **burst**: a
backlog is drained at the handler's pace rather than at one job per poll, which
is what turns a 100k-account first ingest from fourteen hours into minutes
(ADR 0003). The two slots that do it are then *busy* for the length of that
backlog, and in one process they share the api's default ten-connection pool with
every HTTP request. A request that arrives mid-backlog waits for a connection
behind one job — tens of milliseconds, because a job holds a connection for its
own run and the pool hands them out in order, not for the length of the queue.
That is the price of one container, and it is the whole of it: nothing is
dropped and nothing times out. If it is not a price you want, the two-service
shape above is the answer — the worker's backlog is then somebody else's pool.
There is no throttle to turn down in between; `localConcurrency` is measured
against that pool and lowering it would slow the backlog without giving HTTP a
connection back.

The main database pool defaults to **10 connections for `serve`**, including
`serve --embedded-worker`, **16 for a standalone `ocmgr worker`**, and **4 for CLI
commands**.
Set `OCMGR_DB_POOL_SIZE` to an integer of at least 2 to override the limit per
process. Migration commands need two connections: one holds the advisory lock
while the other runs migrations.
Set it on the API and worker services independently; total capacity must include
all replicas and the separate authentication and pg-boss pools. This setting
changes neither of those separate pools. Raising it does not fix a job that
opens a second transaction while holding its first connection.

`ingest.inbound` has eight processing slots per worker process. Under contention,
the automatic share is `ceil(8 / workspaces)`, minimum one. Set
`OCMGR_INBOUND_MAX_SHARE` to `0` (the default) for that share, or `1` through `8`
to lower it; restart the core worker after changing it. A workspace can borrow
spare slots whenever no other workspace has a runnable head below its share.
A lone workspace therefore retains all eight slots, including when another
workspace has a long-running receipt but nothing else runnable.

Merged intake is on by default (`OCMGR_INBOUND_MERGE=off` turns it off). A
fetch then contains up to sixteen receipts and owns
one of those same eight slots until every receipt settles. The fair-share
scheduler is the only fetch-slot owner. A separate process-wide pool of eight
I/O permits bounds provider preparation, Polar admission, merged dispatch and
ordinary handlers across all fetches. Several receipts in one batch can prepare
concurrently. I/O permit holders never request a fetch slot or another I/O
permit, so waiting for I/O within an admitted fetch creates no acquisition cycle.
Sibling handlers register their contexts concurrently before batch preparation.
Receipts that fall back to individual commits reuse completed preparation when
its inputs are unchanged and can be safely copied for reuse. Copy failures skip
reuse and leave preparation to the individual handler. Retryable provider
preparation failures follow the individual receipt's retry policy without
immediately repeating the provider request.

Before claiming a job, the worker chooses the least recently served runnable
workspace below its share, or the least recently served runnable workspace if
all contenders have their share. Active-only workspaces count toward shares but
do not prevent borrowing. Already-running handlers finish; new contenders get
preference as slots become free. No receipt is fetched and requeued for fairness,
so fairness creates no extra inserts, completions or processed-job durations.

Subject groups still serialize deliveries about the same connection/subject or
known member. An indexed scan of distinct workspace/subject pairs skips active
subjects before looking for due receipts; its work grows with the number of
subjects, not receipts queued behind one subject. pg-boss claims the selected
ID using its normal due-time, group and locking checks. If another process wins
that ID, the worker tries the other contenders once before its next poll. All shares and service order are
local to the worker; no queue priorities are changed. The lone-workspace path
keeps parallel native fetches with a cheap two-workspace probe at most once per
500 ms, so new contention is discovered at the first fetch after that interval.
The normal polling backstop is two seconds.

The receipt key, `short` queue policy, busy/billing deferrals and minute recovery
sweep are unchanged. Intake acknowledges after durable storage without waiting
for a slot. `piece.inbound`, publishing and sink queues retain their scheduling.

OCMGR names repeated statements so Postgres can reuse their plans on each
connection (ADR 0053). Postgres can still choose a custom plan when parameter
values affect the cost. This needs a session that keeps its prepared statements. Set `OCMGR_DB_PREPARED_STATEMENTS=off` when a
pooler in transaction mode sits between OCMGR and Postgres. Without the
setting, the first "prepared statement does not exist" error turns naming off
for that process and logs one line.

A process names at most 400 statements. When it reaches that number, it logs
one line that starts with `ocmgr: 400 statements are named`. It keeps counting
candidates in a bounded LRU cache. Counts halve every 10,000 eligible statements;
a candidate with a decayed count of at least five replaces the coldest named
text only when its count is higher. At most 20 replacements happen in any rolling minute.
Clients `DEALLOCATE` retired names before their next ordinary query, then remove
node-postgres's parsed-statement entry, so a returning text can reuse its name.
Idle clients clean up when next used; transaction rollback runs before cleanup,
and cursor/stream submittables retain their existing protocol.
`preparedStatementStats()` from `@ocmgr/db` reports retained SQL texts (`tracked`),
active names (`named`), discarded candidate entries (`forgotten`), replacements
(`evictions`) and eligible unnamed executions at capacity (`refusedAtCap`).
Set `OCMGR_DB_PREPARED_DEBUG=1` to also print one stderr line at the first cap hit:
the ten named texts with the highest counts, each limited to 160 characters.
It includes SQL text, never bound parameter values; literal SQL remains visible.

API and worker connections also set `idle_in_transaction_session_timeout` to five
minutes and TCP keepalives that find a vanished client in about two minutes, so a
process that dies inside a transaction can't hold its locks for the kernel's
two-hour default. Neither needs a Postgres restart or setting. To see who holds or
waits for the vault's workspace lock, join `pg_locks` (`classid = 20260910`) to
`pg_stat_activity`.

Reading a credential takes no lock, and an OAuth refresh holds no vault lock and no
row across its HTTP. It holds an advisory mutex (`classid = 20261106`) and one pooled
connection for at most fifteen seconds, which shows as `idle in transaction`. A process
runs at most half of `OCMGR_DB_POOL_SIZE` of them at once and queues the rest without
a connection, and nothing else waits on what they hold, so a hung token endpoint shows
as failures on that connection and not as pool checkout timeouts. One can pin its
connection longer only while saving a token behind a row something else is holding.
(ADR 0015's credential locking amendment).

Gateway calls reserve two connections together. Tone judgments use one connection
and can occupy at most a quarter of the pool, rounded down with a minimum of one.
Gateway calls, tone judgments and OAuth refreshes share a per-pool limit that leaves
one checkout for ordinary requests while providers respond. On a two-connection
pool, a gateway call needs both connections and runs alone.

Main connections identify themselves in `pg_stat_activity.application_name` as
`ocmgr-api`, `ocmgr-worker` or `ocmgr-cli`; pg-boss connections use `ocmgr-jobs`.
After deploying a setting, inspect the labels and current connection counts:

```sql
SELECT application_name, count(*) AS connections
FROM pg_stat_activity
WHERE application_name IN ('ocmgr-api', 'ocmgr-worker', 'ocmgr-cli', 'ocmgr-jobs')
GROUP BY application_name ORDER BY application_name;
```

Pools open connections on demand, so these counts can be below their limits.

**Migrations run once per deploy**, as `preDeployCommand: ocmgr migrate`,
not on every container's boot. The compose entrypoint takes a
`pg_advisory_lock` to make concurrent boots safe; here the platform serialises
it, and a migration that fails stops the deploy instead of leaving containers
crash-looping.

**There is no disk.** `/data` holds exports, the avatar cache and pre-upgrade
dumps, all regenerable. A Render service with a disk cannot do zero-downtime
deploys or run more than one instance, which is a high price for a cache. The
Blueprint carries a commented `disk:` block for an install that would rather
keep exports.

Remote CSV, Slack export and Slack analytics paths must stay inside
`OCMGR_IMPORT_DIR/<workspaceId>`. The base defaults to `$OCMGR_DATA_DIR/imports` when `OCMGR_DATA_DIR` is set, otherwise
`/data/imports`. Create the workspace subdirectory and stage imports there before creating
or verifying a connection through REST or hosted MCP. Symlinks cannot escape
it; use a file or subdirectory beneath the root, not the root itself. Custom
CSV `catalogueDir` paths have the same restriction. Local CLI and stdio MCP
commands retain the operator's filesystem access. `OCMGR_EXPORT_DIR` controls
export output separately; the worker deletes export files older than
`OCMGR_EXPORT_TTL_HOURS` (default 24) on its hourly sweep.

**Auto-deploy is off.** This repository carries a deploy button, so a trigger on
`main` would redeploy every instance a stranger created from it. Turn it on for
your own instance in the dashboard (Settings → Build & Deploy), or deploy
deliberately with `render deploys create ocmgr-api --wait`.

**`numInstances: 1`, declared rather than defaulted.** The rate limiter is
in-process (ADR 0024), so every limit is enforced once per replica and a
per-caller ceiling of 600 a minute becomes N × 600 across N of them. One
instance is an honest limit; four is a limit that quietly stopped meaning
anything. Scale when you need the capacity — but scale knowing that, and see
[Who the client is](#who-the-client-is), because the per-caller bucket is the
thing being multiplied.

---

## Deploying it

### From the dashboard

1. Push the branch containing the Blueprint to your Git provider. Render builds
   committed source, not a local checkout.
2. In Render choose **New → Blueprint**, connect the repository, name the
   Blueprint and select that branch. Set **Blueprint Path** to
   `deploy/render.yaml`; leave the service root directory at the repository root.
3. Review the three Starter services and Basic 1 GB Postgres, all in Frankfurt.
   Check Render’s displayed estimate before creating them. The default storage
   is the managed database; no persistent app disk is attached.
4. Supply the single prompted value, `OCMGR_MASTER_KEYS`. Generate it locally:

   ```sh
   node -e 'console.log("k1:" + require("node:crypto").randomBytes(32).toString("base64"))'
   ```

   Keep the full `k1:…` value in a password manager as well as Render. The API
   owns this setting and both workers reference it. Preserve old keys for as
   long as retained database backups need them.
5. Create the Blueprint and wait for the API migration and all three services
   to deploy. If a worker starts before the first migration completes and fails
   on missing tables, redeploy that worker after the API is healthy.

Render generates `OCMGR_AUTH_SECRET` once in the shared `ocmgr` environment
group. Back it up too; changing it is not a routine reset. The API gets
`OCMGR_PUBLIC_URL` from its own `RENDER_EXTERNAL_URL`, which is already a full
HTTPS URL, and **each worker reads `RENDER_EXTERNAL_URL` too** rather than
referencing the API’s `OCMGR_PUBLIC_URL`: a `fromService` pointing at another
`fromService` is not something this repository can test, and if it resolved
empty the only symptom would be member links on routed Slack cards losing their
host. No placeholder URL or second deploy is required for sign-in. For a custom
domain, see below.

Optional integrations are **not creation prompts**. Add their values to the
`ocmgr` environment group in the dashboard when needed; the `# Optional:` names
in the Blueprint and `deploy/.env.example` document them. Omitted values survive
later Blueprint syncs. Render ignores `sync: false` inside environment groups,
so only the API’s vault key uses it, at service level.

[Render’s Blueprint setup](https://render.com/docs/infrastructure-as-code),
[environment rules](https://render.com/docs/blueprint-spec#prompting-for-secret-values)
and [default URL](https://render.com/docs/environment-variables#render_external_url)
are the platform contracts this setup uses. A successful schema check does not
prove deployment: complete the instance checks below on the actual Render stack.

### From the CLI

```sh
brew install render                                  # or see render.com/docs/cli
render login
render blueprints validate deploy/render.yaml        # exits non-zero on a bad file
```

The CLI validates a Blueprint but does not create one — that is a dashboard or
Git operation. Once the services exist it drives them:

```sh
render services                                      # ids and status
render deploys create ocmgr-api --wait
render ssh ocmgr-api                            # a shell in the running container
render psql ocmgr -c 'select 1'
```

`render ssh` needs a paid instance; Free has no shell at all, which is one of
the reasons the Blueprint asks for Starter.

### Then, in order

Every step below is a command followed by the command that proves it worked
(ADR 0019). Stop at the first one that fails.

Use the API service’s **Shell** in the Render dashboard for the `ocmgr`
commands below, or connect with `render ssh ocmgr-api`. The workspace must exist
before its first owner can be created.

**1. Check the public service**, from your own terminal:

```sh
curl --fail 'https://<your-service>.onrender.com/healthz'
# → {"status":"ok","database":"ok","latencyMs":…}
curl --fail 'https://<your-service>.onrender.com/healthz?whoami=1'
```

The second response should identify your client address. In the API shell run
`ocmgr doctor --json`; if `trusted_proxy` fails, follow its hint to correct
`OCMGR_TRUST_PROXY` in the Blueprint and sync/redeploy. See
[Who the client is](#who-the-client-is) for the external verification.

**2. Create the workspace**, in the API shell:

```sh
ocmgr workspace create --name "Render Test" --json
# → {"id":"…","name":"Render Test",…}
```

For a populated test community, run this **instead** of `workspace create`:

```sh
ocmgr spike --name "Render Test" --fixture 200 --seed 7 --noise medium \
  --out /data/spike --json
# → a summary including workspaceId; the synthetic community is in Postgres
```

With real sources, the spike review HTML contains identity details and the JSON
summary includes source configuration. Both files are written owner-only.
For outputs from older versions, restrict the existing files in the directory
you used with `--out` (the default was `docs/spike`). For example, run
`chmod 600 my-community.review-queue.html my-community.summary.json` there,
substituting your workspace slug. Check any copies you shared separately.

Copy the returned `id` (or `workspaceId` for `spike`). Set it in this shell:

```sh
export OCMGR_WORKSPACE=<workspace-id>
ocmgr stats --json
```

For later shells, add `OCMGR_WORKSPACE` to the shared environment group and
redeploy the API and core worker, or keep passing `--workspace <id>`.

**3. Create the first owner**, in the same API shell:

```sh
ocmgr admin user create --email you@example.com --json
# → {"signInUrl":"https://<host>/auth/…",…}
```

Open `signInUrl` in your browser and verify the workspace appears. The command
prints the link even without SMTP. `SMTP_URL` and `OCMGR_MAIL_FROM` can be added
later for email delivery; everybody after the first owner can be invited from
Settings → Members.

**4. Check the whole instance and both workers**, in the API shell:

```sh
ocmgr doctor --json
ocmgr jobs status --json
ocmgr jobs ls --queue system.canary --state completed --json
ocmgr jobs ls --queue piece.canary --state completed --json
```

Allow the first five-minute cron tick to complete. Both canary lists should
contain a completion within 15 minutes. A running worker alone does not prove
it is ready to accept backfills; see [Partition liveness](#partition-liveness).

Record the deployed commit, health and doctor results, both canary completions,
and successful browser sign-in when testing the Blueprint. Redeploy all three
services from the same commit, then repeat the checks and `ocmgr stats --json`
to verify the workspace and data survived. Do not copy sign-in links, database
URLs or keys into an issue or test report.

What `doctor` says on a correctly configured Render instance:

| Check | Expected | Why |
|---|---|---|
| `env`, `postgres`, `extensions`, `migrations` | ok | Render Postgres has `pg_trgm`, `unaccent` and `pgcrypto`; `migrate` ran in the pre-deploy step |
| `app_role`, `rls`, `auth_role` | ok | created by the migrations, not by the platform |
| `db_password` | ok | Render generated it; no value that ships in this repository is in play |
| `public_url` | ok | the Blueprint supplies the full HTTPS URL; doctor fetches its `/healthz` through the public load balancer |
| `trusted_proxy` | ok, naming the address it resolved | fails and names the right number if `OCMGR_TRUST_PROXY` disagrees with the chain |
| `cookie_security` | ok | Render supplies an HTTPS origin, so cookies are `Secure` |
| `agent_auth` | ok | every OAuth identifier comes from that URL (ADR 0009) |
| `signing_key` | ok | it builds the same authorization server `agent_auth` describes, and repeating that failure would only bury it |
| `outpost` | skipped | no `OUTPOST_URL`: events are recorded and readable, and nothing is delivered. The Blueprint's `events` block is commented |
| `smtp` | skipped until `SMTP_URL` is set | an instance where the operator reads sign-in links out of the log is a supported one |
| `data_dir` | ok | `/data` exists in the image and is writable; ephemeral without a disk |
| `connector-credentials` | skipped | no `GITHUB_TOKEN` or `SLACK_BOT_TOKEN` until you connect a source |

`doctor` exits non-zero only on `failed`. A skip is not a failure.

### And then, the community

The workspace and owner now exist. If you used `spike`, the UI already has a
synthetic community to inspect. To test a real source, use the same API shell
with `OCMGR_WORKSPACE` set to that workspace’s id:

```sh
# A source. `setup` prints the vendor page to visit and what to do there;
#    `verify` is the check.
ocmgr connection setup github
# store the token on the connection so both served requests and workers can use it:
ocmgr connection create \
  --kind github --config '{"org":"<org>"}' --secret token="$GITHUB_TOKEN" --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr match --all --json
ocmgr profiles rebuild --json
ocmgr stats --json
```

**Check**: `stats` returns identities, members and links, and the numbers move
after the ingest. `docs/connectors.md` is the page per source; the plugin's
`connect-sources` skill is the same sequence with a check after every step.

```sh
# One card in a channel, which is the first thing anybody else at your
#    company ever sees of this.
ocmgr connection discover <slackConnectionId> --json
ocmgr routing rule create "New issues → #community" \
  --source github --connection <slackConnectionId> --channel C0123456 --json
ocmgr routing test <ruleId> --json
```

**Check**: the message arrives. `ocmgr routing deliveries --status skipped`
is the first thing to run if it does not — `missing_scope`,
`channel_not_found` and `not_in_channel` are recorded on the row rather than
retried. `docs/routing.md` is the page.

### And one thing that is on, and has nowhere to go

The nightly dump and the hourly decisions-only one are already scheduled — the
worker runs them, there is no crontab — but on Render there is no disk, so until
`OCMGR_BACKUP_PUBKEY` and the `OCMGR_BACKUP_S3_*` values are set they
record `skipped` every night and no second copy exists. [Backups](#backups) is
the section, and it is not optional reading on this platform.

```sh
render ssh ocmgr-api -- ocmgr jobs status --json | jq .backups
```

**Check**: `known` is true and `last.status` is `"ok"`. `"skipped"` means the job
ran and had nowhere to write.

### Two things that are off, and stay off unless you say otherwise

**Billing is off.** `OCMGR_BILLING` is unset in the group, and unset means
`off`: no `/webhooks/polar`, no `/v1/billing/*`, no Billing section in Settings,
and no gate on any write. It is what a self-hosted OCMGR is, and it is what
a hosted instance is until somebody deliberately sets `polar` and the four
`POLAR_*` values. `docs/billing.md` is the page, including why the checkout and
the portal need a *session* rather than an API key.

**Outbound delivery is off.** Every event is recorded in `outbound_events`
whatever happens, and `GET /v1/events` pages the log — so polling is a supported
integration, not a workaround. Delivering to a customer's webhook or queue needs
Outpost, which is the commented `events` block at the bottom of
`deploy/render.yaml`: a Key Value instance, a RabbitMQ and Outpost itself, about
$26.50/month. The block uses the events image and keeps
`OCMGR_EGRESS_PRIVATE=deny`: delivery runs behind the image's egress proxy, the
app reaches only the origin `OUTPOST_URL` names, and customers are offered
webhook destinations. Until the block is uncommented, leave `OUTPOST_URL` unset
and use polling. See [delivery egress policy](events.md#delivery-egress-policy),
including how to replace consumers from an image without the proxy.

---

## A custom domain

Add it in the dashboard (Settings → Custom Domains), point the CNAME, wait for
the certificate, then — and this is the step that is easy to forget —
**replace the `OCMGR_PUBLIC_URL.fromService` block with
`value: https://<your-domain>` in all three services — the API, the core worker
and the pieces worker — then sync the Blueprint and redeploy them.** Each reads
`RENDER_EXTERNAL_URL` independently, so changing only the API leaves the workers
on the `onrender.com` address. A dashboard-only override would be replaced on
the next Blueprint sync.

It is not cosmetic. That value is the OAuth issuer, every workspace's
`/mcp/{workspace}` resource identifier, and the audience every access token is
bound to (ADR 0009). Changing it invalidates the tokens agents already hold:
anybody who connected Claude.ai or Cursor reconnects once. It is also the only
trusted origin for session cookies, so a stale value makes sign-in redirect
somewhere that does not exist.

`ocmgr doctor`'s `agent_auth` check asks the four questions that otherwise
fail silently, from outside, over that URL. Run it after the change.

## Link domains

Tracked links (ADR 0046) are off unless `OCMGR_LINKS=on`. With them on, links
live on the instance host at `/l/<slug>`, and on every domain listed in
`OCMGR_LINK_POOL_HOSTS` at the root, `/<slug>`. A pool domain is just another
name for the same API service: the redirect reads the `Host` header, so the
domain needs DNS at the service and a certificate, and nothing else. It then
serves links, `/healthz`, `/robots.txt` and a plain root page, and none of the
app. Set `OCMGR_LINK_POOL_ROOT_URL` to make the root of every pool domain a 302
to that address instead; a workspace's custom host keeps the plain page.

**On Render**, add each pool domain to the API service as a custom domain
(Settings → Custom Domains), point its record as the dashboard says, and wait
for the certificate. Do not change `OCMGR_PUBLIC_URL`: that stays the app's own
address. Then:

```sh
curl -fsS https://goto.community/healthz     # {"status":"ok","service":"ocmgr-links",…}
ocmgr doctor --json | jq '.checks[] | select(.name == "link_host")'
```

**On the compose `tls` profile**, Caddy is started as
`caddy reverse-proxy --from $OCMGR_PUBLIC_HOST`, which answers one name. For
pool domains, give it a Caddyfile (`deploy/Caddyfile`, beside the compose file)
with a site block per domain instead. Caddy
obtains each certificate itself and passes `Host` and `X-Forwarded-For` through,
so `OCMGR_TRUST_PROXY=1` stays right:

```caddyfile
{$OCMGR_PUBLIC_HOST} {
	reverse_proxy app:3000
}

goto.community, mtup.to {
	reverse_proxy app:3000
}
```

```yaml
# deploy/docker-compose.links.yml
services:
  caddy:
    command: caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
    environment:
      OCMGR_PUBLIC_HOST: ${OCMGR_PUBLIC_HOST}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
```

```sh
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.links.yml --profile tls up -d
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json | jq '.checks[] | select(.name == "link_host")'
```

`doctor`'s `link_host` check fails naming any pool domain that does not answer
over HTTPS as this instance, and is skipped while `OCMGR_LINKS` is off. The
redirect's counters, `clicksDropped` among them (a click that redirected and
could not be recorded), are on `/healthz?deep=1` under `links`.

**Who may use a pool domain.** A shared link domain is a reputation every tenant
shares, so an instance that hosts strangers (`OCMGR_HOSTED=1` or
`OCMGR_BILLING=polar`) holds it to a bar. A workspace needs an owner who has
signed in with a verified email before it can put a link on one, or on the
instance host, which is the app's own sign-in origin and whose blocklisting would
harm every tenant. Below that a create is refused with `FORBIDDEN`, and only a
custom domain the workspace has verified is open to it. With billing on, a custom
slug on a pool domain also needs an active plan. A self-hosted instance's pool domains are the
operator's own, so neither applies there. Targets are not reputation-checked.

**Taking one link down.** When a link on a shared domain is reported, stop it
without touching anybody else's. The operator holds the short URL rather than a
workspace, so at a terminal it finds the link across workspaces:

```sh
ocmgr links takedown https://goto.community/k3f9qx2 --reason "phishing, ticket 123" --json
curl -s -o /dev/null -w '%{http_code}\n' https://goto.community/k3f9qx2   # 410 within a minute
```

The link answers 410, records nothing and names no target; its slugs stay held,
its rows stay, and the audit row in the workspace says why and that the operator
did it (`after.operator`). A terminal has no signed-in person, so that row names no
one; keep the ticket in the reason. A workspace owner can do the same to their own link over REST or MCP with the admin scope.
Only the operator can undo it, with `--restore`, because a takedown the link's
owner could reverse would not be one.

---

## Who the client is

`OCMGR_TRUST_PROXY=1` in the environment group, and it matters more than it
looks (ADR 0024). Render terminates TLS at its load balancer and forwards to the
container over HTTP with `X-Forwarded-For`; that setting is what lets the process
work out who is calling, and the unauthenticated rate-limit bucket is keyed on
the answer.

Get it wrong in either direction and nothing fails loudly:

- **Too low, or unset.** The address that resolves is a *proxy's* — the inner
  load balancer's, or the socket peer's with nothing trusted. It is the same
  address for everybody, so every caller in the world shares one bucket and one
  key-guessing loop answers 429 to everybody trying to sign in. Nothing is
  logged, because nothing failed.
- **Too high, which is the worse of the two.** The count says more proxies
  appended entries than actually did, so the resolver reaches past the ones
  they wrote and into the part of `X-Forwarded-For` the *caller* sent. A client
  that sends no forwarded header of its own resolves to nothing and joins the
  shared bucket; a client that pads the header with one entry per excess hop
  picks its own address, and therefore its own rate-limit bucket, on every
  request. That is the failure mode worth measuring for: the limit is not
  merely coarse, it is opt-out.

`1` is the number to **start** with rather than the number to trust, and there
is a documented reason to expect it may be 2. Render's uptime page states that
all inbound requests to a web service pass through Cloudflare for DDoS
protection — which is a proxy in front of their own load balancer. What Render
does not document *anywhere* is its proxy request headers: no page names
`X-Forwarded-For` at all, let alone how many entries it will carry or whether a
client-supplied one is overwritten or appended to. (The two inbound headers they
commit to in writing are `CF-Ray` and `Rndr-Id`.) Treat the hop count as
measured, and as something that can change without notice.

So measure it, and re-measure it after any Render-side change:

```sh
curl -s https://<host>/healthz?whoami=1 | jq .client
render ssh ocmgr-api -- ocmgr doctor --json \
  | jq '.checks[] | select(.name == "trusted_proxy")'
```

The `trusted_proxy` check makes that request itself and, when the setting is
wrong, names the number to use in its hint. Change it in the environment group
and redeploy.

Two smaller things follow from the same design. The bucket for an IPv6 caller is
its **/64**, not its address — the smallest block anybody is allocated, so a
per-address bucket would be no limit at all — which means two people behind one
prefix share a budget, exactly as two behind one IPv4 NAT always have. And the
limiter is in-process, so `numInstances` multiplies every ceiling; see
[What the Blueprint declares](#what-the-blueprint-declares).

---

## Backups

Keep provider recovery and OCMGR's encrypted logical backups independently.
A managed or replicated Postgres may also archive WAL; inspect its archiving,
retention and recovery with the provider's own tools.
Repmgr replicas are availability copies, not protection against an accidental
write or erasure. A successful logical restore does not prove WAL/PITR recovery.
The single-node Fly option has volume snapshots and no WAL-backup provisioning.
Both shapes still require the encrypted off-site backups and restore tests below.

When `DATABASE_URL` enables TLS, backup and restore use the database client’s certificate verification policy. For a private certificate authority, set `sslrootcert` in the URL to its PEM file on the backup host. The shipped PostgreSQL tools use system trust for hostname verification when no CA file is configured.

**Render's point-in-time recovery** comes with every paid Postgres plan. The
*window* is set by your Render workspace plan, not the database plan: Hobby
gives 3 days, Pro or higher 7. Logical backups are kept 7 days regardless.
Recovery is Recovery → Point-in-Time in the dashboard, and it restores into a
**new** database — so the runbook is: restore, point `DATABASE_URL` at the
restored instance, redeploy, verify with `ocmgr doctor`.

That copy protects you against a bad migration or a bad afternoon. It does not
protect you against losing the Render account, which is why ADR 0014 asks for a
nightly encrypted dump somewhere else — and why the rest of this section is
about the other copy.

### What runs on its own

The worker schedules both of these; there is no host crontab to set up, and
`serve --embedded-worker` on the compose stack runs the same two.

| Job | When | What it takes |
|---|---|---|
| `system.backup` | 03:00 daily | The whole database, `pg_dump -Fc`, `pgboss.archive` excluded |
| `system.backup_decisions` | :17 hourly | Decision/configuration tables: links, negative assertions, review decisions, overrides, tags and assignments, segments and membership history/status/snooze, custom fields and values, organisation aliases, notes and revisions, saved reports, routing rules, sinks, connections, instance app installations and lifecycle receipts, workspace vault keys/canaries, API keys and workspace settings |

Neither can start while the other is running: 03:00 plus 03:17 means any full
dump longer than seventeen minutes would otherwise have the hourly one starting
underneath it. They take an advisory lock in the database — the one thing every
dump has in common, so it covers a `ocmgr backup` run by hand at the wrong
moment too — and the loser records `skipped`, not `failed`.

The hourly archive keeps decision/configuration tables under
`ocmgr-decisions-…` and retains its own 24 copies, so it never ages out the
nightly copies beside it (which keep 14). Filter-selected members' human statuses
and snoozes share `segment_memberships` with derived membership history; the
whole table is included, so that history contributes to hourly backup size.
Connection ciphertext, its wrapped workspace key and its canary come from the
same snapshot. Keep the corresponding `OCMGR_MASTER_KEYS` separately: the
wrapped key cannot be reconstructed from a master key alone.

This is a **data-only rescue archive**, not a complete database: it goes back
on top of the nightly dump it follows, never on its own. A plain `pg_restore`
of it into a restored database collides with every key the nightly already
brought back, so `ocmgr restore --decisions` is the command that applies it:

```sh
createdb ocmgr_restored
ocmgr restore <nightly ocmgr-….dump.age> --into postgres://…/ocmgr_restored --json
ocmgr restore <hourly ocmgr-decisions-….dump.age> --decisions \
  --into postgres://…/ocmgr_restored --dry-run --json      # what it would change
ocmgr restore <hourly ocmgr-decisions-….dump.age> --decisions \
  --into postgres://…/ocmgr_restored --json
# then, for each id in the overlay's .workspaces (it prints these as .next):
DATABASE_URL=postgres://…/ocmgr_restored ocmgr profiles rebuild --workspace <id> --json
```

Both restores run as the role `ocmgr restore` always needs (the database
owner with BYPASSRLS, or a superuser), with `--privkey` or
`OCMGR_BACKUP_PRIVKEY` for an encrypted file, and with nothing serving from the
database in between: stop the app first.

**The rule.** The overlay applies only to a database that is entirely older
than the archive: the nightly dump it follows, freshly restored, with the app
stopped. On that database the archive is the later truth and wins for every
decision row it holds, tombstones and un-tombstones alike (a tag deleted and
re-created since the nightly comes back live). Before it writes anything the
overlay refuses, with `CONFLICT` and no override, a database that holds any
`audit_events` or `outbound_events` row created after the archive was taken
(its manifest's `startedAt`) in any workspace the archive holds. The message
names the newest such time, its table, action or topic, and workspace. Every
decision records an audit row and every label change an event; migrations
write neither, so restoring and then migrating the nightly does not trip it.
An archive without its `.manifest.json` is refused, because nothing else says
when it was taken. `--force` is refused with `--decisions`.

**The timestamp check is a tripwire, not proof that a live database is safe
(CF-kaipbvjs).** `created_at` can be a transaction's start time: a transaction
started before the archive and committed after its snapshot escapes the check.
Some writes use the application clock and the manifest uses the backup process
clock, so clock skew also escapes it. Stopping the app after such writes does
not make that database eligible. Restore the earlier nightly into a **new,
isolated database**, keep all apps, workers and other writers disconnected,
and apply the hourly archive there. Do not apply it to the live database even
when the dry run succeeds. Enforcing this from database history would require
snapshot/commit provenance that these archives do not contain.

A workspace key rotation between the two backups can make an hourly overlay
incompatible with the nightly snapshot. For example, a routine token lives in
the nightly snapshot while the hourly archive carries the new workspace key.
If the overlay would keep ciphertext encrypted under the previous key, both
the dry run and the restore fail and identify its table. The transaction rolls
back. Recover from a full backup taken after the rotation and an hourly archive
that follows it, or use the nightly backup alone. A master-key rewrap preserves
the workspace key and its canary.

Connection verification comes from the hourly archive alongside its credentials
and settings. Ingestion cursors and last-success timestamps stay with the
nightly data. Sink backfill dates, cursors and receipt retention boundaries
also stay with the nightly snapshot containing their delivery history.
When the archive restores an active connection, the next inbound
recovery sweep can pick up receipts that the nightly snapshot held for its resume.
Automatic enrichment requests parked for a stopped provider become eligible
when an hourly provider is added, resumed or reconfigured. The routing worker
rechecks released Slack cards on live rules and skips stale cards. For any
remaining reconnect holds, the restore report's `next` list gives the affected
Slack connection's `ocmgr connection verify` command. Run those commands
against the restored database after the final overlay and offline re-erasure.
Verification settles cards on retired rules even when the workspace has no
live rule for the worker to discover.

The hourly archive carries instance app installation ownership, release history
and grant-check times. It also carries the signed-event digests used to recognise
previously applied GitHub and Slack lifecycle notifications after a grant is
renewed or transferred. Both dry run and restore refuse an archive that cannot
account for these receipts or their workspaces. Recover a full backup or PITR
point containing the receipts, or use a following hourly archive that carries them.
Older hourly files omitted the installation registry. An overlay of
those files can proceed when the nightly has no live claims and the archive's
shared snapshot confirms the same total number of historical claims, or when
both backups predate any claims. Otherwise, use the full backup alone or an
hourly file containing the registry. The dry run detects the same incompatibility.

**The `erased` count is a partial safeguard (CF-zklqfufs).** It checks direct
member/identity references and merged-away members. It does not reproduce
`redact_member`'s time-window attribution on former and twin holders, nor all
indirect references (note revisions, review decisions and activity tags).
Its schema test detects common reference shapes, not arbitrary person data in
JSON or non-FK columns. Do not use that count as an erasure-completeness check
or bypass the offline restore procedure. Replaying the full attribution rules
in an overlay would need a separate restore design; use the re-erasure step
below before reopening the restored database.

In one transaction it then inserts the archive's rows the database lacks and
updates the ones that differ, and rebuilds each workspace's member
assignments from its links, so the afternoon's merges are merged members
again. Its report counts, per table:

- `skipped`: archived rows naming a member, identity, organisation, activity
  or workspace the nightly dump does not have (created after it). They are not
  applied; re-ingesting re-creates the source rows under new ids.
- `erased`: archived rows naming a member or identity this database's
  `member.redacted` audit rows erased, or a member merged into one. They are
  never written, whatever the archive holds.
- `notInArchive`: rows the database has and the archive does not, removed
  between the nightly dump and the archive. They are left in place; the
  overlay never deletes. `notInArchiveKeys` lists the first fifty by key, so an
  untag, the `team` tag taken off somebody or a manual segment removal can be
  redone by hand.

A member the database has merged into another (as the member rebuild below
does) is read as the member it was merged into, so running it twice before
anything else writes to the database changes nothing the second time.

### Reconcile access before reopening a restored database

Browser sessions, invitations, workspace memberships and connected-agent OAuth
tokens come from the full backup or PITR point. The hourly overlay carries API
key revocations as of its snapshot. Access removed after the relevant snapshot
may still appear active. Keep the restored instance isolated while checking
the access changes recorded since that snapshot.

For each workspace, point the CLI at the isolated database and run
`ocmgr admin user list --workspace <id> --json`, `ocmgr admin agent list
--workspace <id> --json` and `ocmgr apikey list --workspace <id> --json`.
Reapply recorded user removals, role reductions, invitation cancellations,
agent disconnects and key revocations using the corresponding admin commands.
Repeat the listings and compare the results with the access records. For
sessions or token revocations that cannot be reconciled individually, use a
recovery point that includes the revocations or invalidate the affected
credentials before enabling sign-in and API traffic.

SSO providers, verified domains, SCIM provisioning credentials and account
factors also come from the full backup or PITR point. Compare
`ocmgr sso provider show --workspace <id> --json`,
`ocmgr sso domain list --workspace <id> --json` and
`ocmgr sso scim status --workspace <id> --json` with the identity provider
and the workspace's change records. Reapply provider and domain changes.
Revoke each restored SCIM token that was subsequently revoked with
`ocmgr sso scim revoke <credentialId> --workspace <id> --json`, then check
status again. Reconcile deprovisioned people with the IdP's assignments.

A removed passkey or a spent backup code can also return with its snapshot.
If the recovery point predates a factor change and the account's current
factors cannot be reconciled, verify the account holder's identity and run
`ocmgr admin user reset-two-factor --email <email> --json` on the isolated
database. This account-wide reset removes their passkeys and authenticator
enrollment and ends their sessions. Arrange fresh enrollment with the holder.

### Reapply erasures before reopening a restored database

Neither a nightly restore nor `restore --decisions` replays erasures made
after the nightly snapshot (CF-maqjfhts). The hourly archive contains no audit
log, observation tombstones or retained transport erasures. A restore can
therefore resurrect someone even when every restore check passes.

Before recovery, preserve the `member.redacted` audit rows from the newest
available database (or a later full backup/PITR recovery) in restricted incident
storage. Run this read as the database owner with BYPASSRLS or a superuser,
using a libpq service/password file; do not put credentials on the command line.
Export **all** erasures, not a timestamp cutoff: transaction times and clock
skew make a cutoff an incomplete record.

```sh
umask 077
psql service=erasure_source -X -v ON_ERROR_STOP=1 --csv -c "
  select workspace_id, id as audit_id, created_at, subjects
  from audit_events where action = 'member.redacted'
  order by workspace_id, created_at, id" > erasures.csv
```

Keep the restored database isolated from applications, workers and outbound
delivery while reconciling that ledger. For every row, inspect the named
`identityIds`, `twinIdentityIds` and `memberId` in the restored graph. Resolve
identities to their **restored** holders: intervening merges/splits may have
changed who a member id represents. If a restored holder also has another
person's accounts, split those accounts using the existing reviewed split flow
before erasing; do not erase a whole holder merely because one account matches.
**An identity absent from the nightly is a blocking reconciliation item.** An
account created AND erased after that snapshot has lost both its identity and
its ingest tombstone. Its absence is not proof of suppression: resuming a
backfill, poll, push or webhook can recreate it. Keep every affected source
closed until one of the two verification paths below succeeds. Retaining an
audit UUID or a request alone does not satisfy this gate.

Preserve a restricted reconciliation ledger alongside `erasures.csv`, before
losing access to the newer database. For each erased account, resolve the
audit's identity UUIDs there to `identities.external_id` and its connection.
Record the workspace, connector selector and the **source namespace** defined
by ADR 0016: the global namespace, or the canonical instance keys, or the
original connection UUID where no instance keys exist. Preserve only those
scope keys, never a whole connection config or credentials. Include the
external id even when the restored graph has no corresponding identity; UUIDs
alone cannot identify an account a connector will ingest under a new UUID.
External ids can themselves identify people: keep this ledger in restricted
incident storage, not logs or the repository. If the newer database is lost,
obtain these scoped keys from the privacy operator/source administrator. An
unresolved key keeps its sources blocked.

Use one of these paths for **every** scoped account, including absent ones:

- **Source suppression verified (`source_verified`).** Have the source
  administrator remove or suppress the account from every ingestion surface
  for that namespace. Using the same source scope and access as the connector,
  check its account lookup and historical/backfill export, polling feed and
  webhook/push producers as applicable. Verify the external id is absent or
  explicitly excluded on each; an account-page 404 alone is insufficient.
  Exclude queued/retry deliveries and old import files containing the account
  before reopening. Record the checks, time and administrator confirmation in
  restricted incident evidence. If any path can still return it, remain blocked.
- **Scoped tombstone verified (`tombstone_verified`).** Recover a later full
  backup/PITR with the retained identity and erasure history, or reapply erasure
  to its reconciled holder when that holder exists in the chosen recovery
  point. Check `erasedSourceIdentities` for the recorded external id on every
  connection in its namespace using an operator harness through `db.tenant`.
  In an isolated disposable copy, ingest a representative source page naming
  that account and verify `erasedDropped` increases with no new live identity,
  observation or activity for it. Preserve that result as evidence. This
  release cannot install a standalone tombstone for an absent account: choose
  a recovery point that contains its retained identity and erasure history, or
  use verified source suppression. Do not insert identity/audit rows by hand.

Record one entry per scoped account in `erasure-reconciliation.json`, initially
`blocked`; use an evidence reference without copying personal payloads:

```json
[
  {
    "workspace_id": "workspace UUID",
    "source_namespace": "connector selector and canonical instance keys, or connection UUID",
    "external_id": "source account id",
    "status": "blocked",
    "evidence": ""
  }
]
```

Compare this ledger with **all** requests and all their scoped accounts; the
following check validates entries, not completeness or the source's behavior.
Run it before reopening any affected source; a nonzero exit means **STOP**:

```sh
python3 - erasure-reconciliation.json <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as ledger:
    rows = json.load(ledger)
required = ("workspace_id", "source_namespace", "external_id", "evidence")
verified = {"source_verified", "tombstone_verified"}
ok = isinstance(rows, list) and bool(rows) and all(
    isinstance(row, dict)
    and all(isinstance(row.get(key), str) and row[key].strip() for key in required)
    and row.get("status") in verified
    for row in rows
)
if not ok:
    sys.exit("STOP: erasure reconciliation is incomplete; keep affected sources closed")
print("Recorded evidence complete; verify ledger coverage before reopening sources")
PY
```

An empty ledger is not evidence that no requests exist. If there were no
requests, record the privacy operator's verified no-requests determination
separately before reopening. Until reconciliation is complete, keep ingestion
workers and scheduled/terminal ingests stopped and inbound endpoints/producers
blocked; a connection pause alone still accepts and retains transport. Include
all connections reading the same namespace and stale exports, retries and
replays in this hold.

Reapply requests with a reconciled restored holder through the admin erasure path
`DELETE /community/v1/user/{email}` on the isolated restore, using the affected
person's restored email, or have an operator invoke the engine's
`redactMember` with the reconciled member id. Do not copy audit tombstones or
null observation columns by hand: those shortcuts omit labels, transport,
thread facts and downstream erasure events. This release has no member-id CLI
erasure command. Ingest suppression currently depends on retained identities
and `member.redacted` audit rows, not a standalone namespace/external-id table.
A ledger replay for absent accounts needs a new scoped suppression contract,
restore support and REST/CLI/MCP parity; that engine change is outside this
recovery-procedure fix. The blocking verification above is mandatory meanwhile.

Verify each reconciled holder has a new `member.redacted` audit row and inspect
its `after` counts and attribution warnings. Check that the restored person's
observations have null values and their attributable retained inbound payloads
are null; resolve every attribution warning before reopening. Preserve the
ledger with the recovery evidence, including requests whose identities were
absent. Rebuild profiles after the overlay and erasures. Resume workers and
sources only after every scoped account has passed the verification gate, so
new `member.redacted` events reach downstream copies without ingestion
reintroducing an erased person. If the newer audit ledger was lost, obtain the outstanding erasure requests from the privacy operator;
the backup alone cannot establish which post-backup erasures are owed.

Observations, activity, audit/event logs and other source/runtime tables remain
in the **nightly full backup or the provider's point-in-time recovery**. This
includes manual profile fragments and manual activity, which cannot be fetched
again from a connector. The hourly archive does not reduce their recovery window.

Every run writes a row to `ops.backup_runs` — successes, failures **and** skips
— and `GET /v1/ops` reports the last one and its age. Failure reasons are
fixed summaries because this history is shared across workspaces; historical
provider errors are also masked when read. The instance operator can rerun
`ocmgr backup --json` to inspect the failure. Storage errors retain known S3
codes and local guidance, never arbitrary provider text that could echo a
credential:

```sh
curl -s -H "Authorization: Bearer ocmgr_live_…" https://…/v1/ops | jq .backups
```

An instance with no bucket and no writable `/data` records `skipped` rather than
failing every night. That is a supported way to run this and a bad way to run
it: read it as "no second copy exists".

### Configuring the copy that matters

```sh
# Once, anywhere but this instance. The PUBLIC half goes in the environment;
# the private half is what decrypts a dump, and belongs in a password manager.
# -pq makes a post-quantum key (age 1.3 or later); doctor fails a classic one.
age-keygen -pq -o backup-key.txt
```

#### Where the private half goes, and what happens if it is lost

The public half is not a secret and lives in the environment of the instance
taking the backups. The private half must not, on any host that is also where
the dumps are — both halves in one place is the situation the encryption exists
to prevent, and `ocmgr doctor`'s `restore_ready` check fails on exactly
that pair. It also **skips rather than passes** when there is no private key
locally, because that is the arrangement working and a green tick would say
restores are proven when nobody has restored anything.

Two places it does belong: a password manager, and the restore workflow's
secret, so the weekly proof runs without anybody holding it. When you restore by
hand, point `--privkey` at a file — `ocmgr restore --privkey
AGE-SECRET-KEY-1…` is refused, because a key typed on a command line is in the
shell's history file and in `ps` for everybody with a login on that machine.

<a id="if-the-private-key-is-lost"></a>

**If it is lost, every backup encrypted to it is lost.** There is no recovery,
no escrow and no second recipient unless you configured one: what is in the
bucket becomes thirty-five days of noise, and the only remaining copy of the
community is the live database and whatever point-in-time recovery the platform
offers. Nothing in OCMGR can help, and nobody at Cloudflare or AWS can
either — they are holding ciphertext.

So treat it the way you treat the recovery code for your password manager: store
it where you would store that, write down where it is somewhere a second person
can read, and once a year have that second person actually find it and run
`ocmgr restore-test --privkey <it>`. That last step is the only one that
proves any of the rest.

Rotating it is an ordinary key change and not a migration: put the new public
half in `OCMGR_BACKUP_PUBKEY`, keep the old private half for as long as
dumps encrypted to it are still in the bucket — thirty-five days under the
lifecycle rule below. Take a new full backup and run `ocmgr restore-test`
with the new identity on the restore runner. Rotation applies to future
dumps. Existing copies still need the old identity.

Then add these optional values to the environment group in Render’s dashboard
(the Blueprint documents their names but does not store their values):

```sh
OCMGR_BACKUP_PUBKEY=age1pq1…                    # the public half
OCMGR_BACKUP_S3_URL=s3://my-bucket/ocmgr    # the bucket must exist
OCMGR_BACKUP_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
OCMGR_BACKUP_S3_REGION=auto                      # `auto` for R2
AWS_ACCESS_KEY_ID=…                                   # an Object Read & Write
AWS_SECRET_ACCESS_KEY=…                               # token, scoped to it
```

The backup command uploads the completed dump and its manifest to the configured
S3-compatible service. It checks each object's size with HEAD and compares the
ETag with the local MD5 when the endpoint supplies an MD5. A local backup can
succeed while replication is unverified. Check `upload.verified` in
`ocmgr backup --json` to confirm both uploads passed. Uploading requires an age
recipient from `OCMGR_BACKUP_PUBKEY` or `--recipient`. Without one, a backup is
refused with `CONFIG` before anything is dumped, and the run is recorded as
failed: a dump leaves the machine encrypted or not at all. `--no-upload` permits
a local-only backup without a recipient.

Two things OCMGR deliberately does not do:

- **It never creates the bucket.** A backup that invents its own destination is
  a backup nobody can find.
- **It never deletes anything off the machine.** Retention in the bucket is a
  lifecycle rule, because a credential that can write backups should not be able
  to delete them, and an expiry the storage provider enforces keeps working on
  the night nothing runs. Thirty-five days, once, per ADR 0014:

  ```sh
  cat > lifecycle.json <<'JSON'
  {"Rules":[{"ID":"ocmgr-35-days","Status":"Enabled",
             "Filter":{"Prefix":"ocmgr/"},
             "Expiration":{"Days":35}}]}
  JSON
  aws s3api put-bucket-lifecycle-configuration \
    --endpoint-url "$OCMGR_BACKUP_S3_ENDPOINT" \
    --bucket my-bucket --lifecycle-configuration file://lifecycle.json
  ```

Locally, `ocmgr backup --keep 14` is the retention, and `/data` is
ephemeral on Render without a disk — which is the whole reason the bucket is not
optional here.

### The role a dump reads with

Every tenant table carries `FORCE ROW LEVEL SECURITY`, and that applies to the
table's owner too (ADR 0004). `pg_dump` runs with `row_security = off`, so a
connection that is neither a superuser nor holds `BYPASSRLS` fails partway
through with `query would be affected by row-level security policy` — after
writing a file that looks like a backup.

The obvious fix is `ALTER ROLE <the role in DATABASE_URL> BYPASSRLS`, and it is
the wrong one: the role in `DATABASE_URL` is what the API, the worker and every
`psql` session on the box log in with, so that one line turns the credential in
`deploy/.env` into a credential that reads every tenant, permanently, for the
sake of one `pg_dump` a night.

So the exemption has a role of its own, and **that role cannot log in**.
Migration 0042 makes `ocmgr_backup`: `NOLOGIN`, `NOINHERIT`, read-only
through Postgres's own `pg_read_all_data`. Migration 0226 explicitly enables
inheritance on that read-all membership so schemas created later are covered.
The backup role is granted to the migrating role `WITH
INHERIT FALSE, SET TRUE`. `ocmgr backup` connects with the same
`DATABASE_URL` as everything else and then `pg_dump --role=ocmgr_backup`;
the transaction that counts rows for the manifest does the same `SET LOCAL
ROLE`, so the yardstick and the dump see the same database. Nothing new goes in
`.env`, and an ordinary query on an ordinary connection is exactly as
constrained as it was before.

On the compose stack and in CI this happens on its own — `POSTGRES_USER` is the
cluster superuser, so the migration can set the two things only a superuser can.
On a managed Postgres whose role merely owns the schema, the migration creates
the role, skips those two, and `ocmgr doctor`'s `backup_role` check prints
what to run once:

```sql
ALTER ROLE ocmgr_backup BYPASSRLS;
GRANT pg_read_all_data TO ocmgr_backup WITH INHERIT TRUE;
GRANT ocmgr_backup TO <the role in DATABASE_URL> WITH INHERIT FALSE, SET TRUE;
```

These are two different membership boundaries: `ocmgr_backup` inherits the
read-only privileges of `pg_read_all_data`, while the application login never
inherits `ocmgr_backup` and must explicitly `SET ROLE` for a dump. Keep the
backup role itself `NOINHERIT`; the explicit membership option is what permits
this one read-only grant. Without it, the default on PostgreSQL 16+ is false,
and a later queue schema can make a full dump fail despite older table grants.

An install set up the old way keeps working: `backup` uses the login role's own
`BYPASSRLS` when there is no privileged `ocmgr_backup`, and says so.

**The `auth_*` tables are in the dump**, and the instinct to exclude them —
sessions, verification tokens, the OAuth provider's signing keys — is wrong. A
restore without them is a database nobody can sign in to, with the
workspace-membership rows gone, which is to say not a restore. What keeps them
safe is that the plaintext never exists outside the process and that the private
half of the age key is not on this machine.

### Proving it, which is the actual requirement

```sh
ocmgr restore-test --json
```

It selects the newest full dump directly inside the configured bucket prefix,
or directly inside the local backup directory when no bucket is configured.
It prefers nonempty archives with a nonempty manifest beside them. If no complete
pair exists, it picks the newest nonempty archive for legacy compatibility. An
explicit local path works even when the configured bucket's credentials are
unavailable. For a bucket URL with no prefix, selection covers files at the bucket root.
When backup history is unavailable, `doctor` dates local archives by the snapshot
time in their names and requires a manifest for archives with a run ID.
`restore-test` restores the dump into a scratch database on the same server, checks it,
and drops the scratch database.
To prove the hourly archive too, name the nightly and a later hourly archive:

```sh
ocmgr restore-test <nightly.dump.age> --decisions <hourly-decisions.dump.age> --json
```

The command verifies the nightly first, applies the hourly archive to that
isolated scratch database using the same implementation as `restore --decisions`,
then reapplies it and checks that no decision rows change. The optional
`decisions` report contains the first overlay's table counts; the added
`checks` entry named `decisions` must be present and `ok: true`. The scratch
database is removed on success or failure as for the full-dump test. A plain
`restore-test` does not exercise hourly recovery.

Five checks catch failures that can survive a successful `pg_restore`:

| Check | What it catches |
|---|---|
| `migrations` | A restored database at a different head from the manifest: the next `ocmgr migrate` would try to re-apply what it already has |
| `row_counts` | A dump that is short. The counts come from the dump's own snapshot, so they are a yardstick rather than an estimate |
| `rls` | Every tenant table must have RLS enabled and forced and carry the `tenant_isolation` policy |
| `tenant_read` | The one that proves the database would *serve*: as `ocmgr_app`, with the GUC set, a workspace's members come back — and with no GUC, none do |
| `vault` | Restored workspace keys or canaries that cannot be decrypted with `OCMGR_MASTER_KEYS`, even though the row counts match |

Restore verification uses the same read role as the backup when counting rows
and choosing a populated workspace. It then switches to `ocmgr_app` to test
that workspace's visibility with and without its workspace ID.
Full restores also reassign the analytics views and functions to the restricted
roles specified by their migrations. The `rls` check reports a failure if a
manual restore left those objects or their private rollups under the wrong owner.
When the optional events profile has created delivery tables, the same check
verifies their restricted owner against the full manifest. Older archives
with Outpost tables need an explicit local `--outpost-role` during recovery.
See [Restoring Outpost delivery tables](events.md#restoring-outpost-delivery-tables).

It exits non-zero on any failed check and records the result in `ops.backup_runs`,
which is what `GET /v1/ops` reports as `backups.lastRestoreTest`. If an archive
cannot be read or the scratch restore fails before verification finishes, the
command records a failed attempt with a generic error. The terminal shows the
cause. A dry run leaves restore history untouched. Shared history
keeps check names, outcomes and fixed summaries, plus numeric duration/size and
encryption status. It omits the dump path, manifest filename/hash, scratch name
and raw verification text, including when reading older history. The operator's
`restore-test --json` output retains the full report for diagnosis. It needs
`CREATEDB` (`ALTER ROLE <role> CREATEDB;`) and the private key, from
`OCMGR_BACKUP_PRIVKEY` or `--privkey` (a file path). Also supply the original
`OCMGR_MASTER_KEYS` through the environment, including every key ID still used
by the backup. The age identity decrypts the dump; the master keys open the vault
inside it. Missing or mismatched master keys fail `vault` when stored keys exist.
With neither stored nor configured keys, `vault` reports `status: skipped` rather
than claiming credentials were tested. The check never prints credential material.
With `restore-test --decisions`, the nightly vault must pass before the overlay,
and the final `vault` result checks the workspace keys and canaries after the
hourly archive has been applied. Supply the master keys needed by both archives.

Every 28 days the release train runs `scripts/evidence/restore.sh` (part of
`pnpm ci:local evidence`, ADR 0055), which proves the full dump: build the
image, seed a community, back it up to a throwaway S3-compatible bucket
(RustFS) as a login role that owns nothing and holds no exemption of its own,
restore it from the bucket, then overlay an encrypted `ocmgr backup
--decisions` archive with `restore-test --decisions`. It proves the code, not
your backups: run `ocmgr restore-test` against a real one too.

For a database somebody has already restored by hand and is about to point
`DATABASE_URL` at, the same five questions without the scratch database (with
`OCMGR_MASTER_KEYS` supplied through the environment):

```sh
ocmgr doctor --verify-restore postgres://…/ocmgr_restored \
  --manifest ./ocmgr-20260909T030000Z.dump.age.manifest.json --json
```

Without `--manifest` it still checks migrations present, RLS, tenant reads and
vault canaries, but cannot compare row counts. It reports `row_counts` as
*failed* rather than passing on a database nobody compared against anything.

### Restoring for real

Prepare cluster roles **before restoring** on a new server. No `pg_dump`
carries roles; migrate a throwaway database on the same recovery server first,
using the recovery owner's connection settings:

```sh
createdb cf_roles && DATABASE_URL=postgres://…/cf_roles ocmgr migrate
```

Then create the empty target and restore into it:

```sh
createdb ocmgr_restored
ocmgr restore s3://my-bucket/ocmgr/ocmgr-…dump.age \
  --into postgres://…/ocmgr_restored --privkey ./backup-key.txt
```

It refuses a database that already has tables in it (`--force` overrides), and
refuses a cluster missing the required roles.

Before reopening traffic or starting workers, complete both [access reconciliation](#reconcile-access-before-reopening-a-restored-database) and [erasure reconciliation](#reapply-erasures-before-reopening-a-restored-database).
Then point `DATABASE_URL` at the restored database, redeploy, and run
`ocmgr doctor`.

---

## Leaving Render

The exit is part of the design (ADR 0011), and it is short because the hosted
stack is the compose file plus a connection string. Everything below is a
command you can run today.

1. **Stop writes.** Scale `ocmgr-worker` to zero instances and put
   `ocmgr-api` in maintenance mode. Ingest and routing both stop; nothing
   is lost, because a connector resumes from its stored cursor.
2. **Dump**, exactly as above. Note the migration head:
   `render ssh ocmgr-api -- ocmgr migrate --check`.
3. **Restore into the new Postgres.** Follow [Restoring for real](#restoring-for-real)
   to prepare the cluster roles and run `ocmgr restore` against the empty target.
   This restores the analytics owners that enforce tenant isolation. Set
   `DATABASE_URL` to the restored database and run `ocmgr migrate` for any pending upgrades.
4. **Bring up the same image** somewhere else. On a droplet that is
   `deploy/droplet/install.sh`; anywhere with Docker it is
   `deploy/docker-compose.yml` and one `.env` from `ocmgr doctor --init`.
   Copy the shared environment group and the API’s service-level settings
   (`DATABASE_URL`, `OCMGR_PUBLIC_URL`, `OCMGR_MASTER_KEYS`) into it —
   `OCMGR_AUTH_SECRET` above all, because a new one cannot read the
   existing `auth_jwks` row and the instance stops being able to mint an agent
   token at all.
5. **Set `OCMGR_TRUST_PROXY` for whatever is in front now.** `1` for a
   sidecar Caddy, or the proxy's own address. Not Render's number.
6. **Point DNS at the new address**, keeping `OCMGR_PUBLIC_URL` the same
   string. Keep it identical and no agent has to reconnect; change it and every
   one of them does.
7. **Verify before you delete anything**: `curl /healthz`, then
   `ocmgr doctor --json`, then `ocmgr stats` against both instances
   and compare the counts.

The alternative targets in the plan — Fly.io, DigitalOcean, Northflank, GCP —
are all the same four steps with a different step 4.

The Railway template is still not written. The droplet script is exercised
end to end in CI.

---

## Cost

From Render's list prices, September 2026. **Verify at launch** — this is a
snapshot of somebody else's pricing page.

| Resource | Plan | Monthly |
|---|---|---|
| `ocmgr-api` | Starter (0.5 CPU, 512 MB) | $7 |
| `ocmgr-worker` | Starter | $7 |
| `ocmgr` Postgres | `basic-1gb` | $19 |
| Render workspace | Hobby (3-day PITR window) | $0 |
| **Base total** | | **~$33** |
| Render workspace | Pro (7-day window, team access) | +$25 |
| Key Value (reserved, `events` profile) | 256 MB | +$10 |
| Outpost + RabbitMQ (reserved, `events`) | 2 × Starter + 10 GB disk | +$16.50 |

Two ways down and one way up. Down: collapse the worker into the api with
`--embedded-worker` (−$7), or run Postgres on `0.1c-256mb`, the cheapest paid
plan and the cheapest with PITR (−$13) — thin for a database carrying trigram
indexes, but real. Up: the plan's own table budgets ~$110/month at ten customers,
mostly a larger Postgres.

The build plan's cost table is the forecast; this one is what the Blueprint
declares today.

## Rotating credential encryption keys

Back up `OCMGR_MASTER_KEYS` separately from the database. A restore without
`OCMGR_MASTER_KEYS` is a restore with no readable connector credentials.

`doctor --init` preserves existing keys and replaces its environment file atomically
with a mode-0600 file. An unreadable existing file is an error, not a fresh install;
a failed replacement leaves the previous file intact. Back up master keys separately
before upgrades as well as before rotation.

To rotate a master key, generate a fresh 32-byte base64 value and prepend it to
`OCMGR_MASTER_KEYS` with a new unique ID. Keep the old entries. Deploy the full
list to every process before running `ocmgr keys rotate-master --json` from a
process with the same list. Run `ocmgr keys status --json` and `ocmgr doctor --json`;
all workspace counts must belong to the active ID and all canaries must pass.
Only then remove old entries from live processes. Retain them securely for any
older backups still within the retention period. An interrupted rotation can be
rerun with both keys configured. On Render, update the API’s service-level
`OCMGR_MASTER_KEYS`, sync the Blueprint to refresh both worker references, and
redeploy all three services before running the rotation command.

To rotate one workspace's DEK and all its stored ciphertext, run
`ocmgr keys rotate-workspace <workspace-id> --dry-run --json`, then repeat
without `--dry-run`. `ocmgr doctor --json` verifies readability afterwards.
The operation uses one tenant transaction; other workspaces are unchanged.

## Request limits and uptime

The HTTP server allows 15 seconds for request headers and 120 seconds to
receive a complete request. CSV and Slack-export browser imports use JSON
batches capped at 1 MiB; profile-photo uploads allow 8 MiB. There is no API
multipart archive upload. API webhook bodies must arrive within the request's
intake deadline (`OCMGR_INTAKE_DB_RETRY_MS`, 6 seconds by default, 2.5 for
Slack; HTTP 503 with `Retry-After`) and are read before any database access. Bodies still arriving hold no
connection, and each process defaults to the pool size minus 2 webhook slots, with a floor of 2. Even an explicit override leaves one pool connection available, so a two-connection pool gets one webhook slot. Bodies waiting for database slots share a 32 MiB limit. `OCMGR_WEBHOOK_DB_SLOTS` and the other `OCMGR_WEBHOOK_*` variables
in `deploy/.env.example` override the defaults; raise `OCMGR_DB_POOL_SIZE`
with them on a busy cell.

Avatar hashes, organisation logos, link icons and profile photos share two
image decode slots per process, refuse inputs above 16 million pixels and
disable Sharp's process cache. Each image's small outputs (hash grids, thumbnail) are made
one after another inside its slot, with shrink-on-load, so stored hashes do not change.
Network fetch concurrency is independent of these decode slots.

The external uptime probe is `GET /healthz?deep=1` over the public HTTPS URL.
Deep snapshots (including failures) are cached for five seconds, with concurrent
refreshes coalesced. Every deep request, including a cache hit, charges the
anonymous per-IP API budget and may return HTTP 429 with `Retry-After`.
`?whoami=1` responses remain private to the request; plain `/healthz` stays
uncached and does not charge that budget. Draining always reports immediately:

```sh
curl --fail-with-body --silent --show-error --max-time 10 "$OCMGR_PUBLIC_URL/healthz?deep=1"
ocmgr doctor --json
ocmgr jobs status --json
```

HTTP 200 means the health checks passed, though the body's `queue.status` can
still say `queue_failing` (see [partition liveness](#partition-liveness)). HTTP 503 with `database: unreachable`
means database access failed; `status: queue_stuck` means queue failure, stale
canary or stuck runnable work, and `queue: unreadable` means inspection itself
failed. Other non-200 responses mean HTTP/proxy/configuration failure; a DNS,
TLS, connection error or timeout is down. A missing canary can still be startup
grace, so check [partition liveness](#partition-liveness) before admitting work.
The owner provisions the monitor, failure threshold, two alerts (down and queue
stuck), recipients and escalation schedule; the app definition creates none of
those. Record periodic alert delivery tests in restricted evidence.

### Usage counts

The core worker runs `usage.rollup` at 00:40 and 12:40 UTC, including when it is
embedded in `serve`. It derives the last three UTC days from inserted rows and
successful deliveries, and keeps count-only history for 25 months. It runs on
self-host installations too. Inspect it with
`ocmgr jobs ls --queue usage.rollup --state completed --json`, then
`ocmgr usage --json`; `ocmgr jobs status --json` includes rollup freshness.


With hosted Polar billing, the core worker also runs `usage.sync` at 00:50 UTC.
It validates the configured meters/products and submits closed-day billable
counts only after a fresh rollup. Missing meter configuration fails the job
without affecting reads. Inspect `ocmgr jobs ls --queue usage.sync --json` and
`usage.lastSyncAt` from `ocmgr jobs status --json`; the latter is the last Polar
acknowledgement. SDK 0.49.0 supports the required models. Self-host workers do
not register or schedule this job. See [billing setup](billing.md#configure-daily-usage-submission).

### Private-network egress

`OCMGR_EGRESS_PRIVATE=deny` rejects private, loopback, link-local and unresolved
URL-valued connection settings (`url`, `baseUrl` and `endpoint`) at create, update
and verify. That early check covers those keys only and is not the boundary: a
setting that names a host some other way, such as a PostgreSQL piece's `host`, is
not checked when it is saved. What refuses it is enforcement at request time,
below: every fetch is checked as it is sent, and pieces whose transports bypass
fetch are refused outright. `deny` is the default with `OCMGR_HOSTED=1`;
`doctor --init` writes `OCMGR_EGRESS_PRIVATE=deny` for self-host installs too,
preserving any value already in the file. Older self-host installs with the
variable unset still use `allow`. Set `allow` only when every workspace is
trusted to reach private integrations. Restart API and workers after changing
it; tenants cannot override it. `ocmgr doctor --json` reports `egress_private`
and warns whenever private egress is allowed with more than one workspace,
including when outbound events are not configured.
Native connector, OAuth, enrichment MCP and approved piece fetch requests under
`deny` pin checked DNS answers and reject redirects on every request, including
requests from previously saved connections. The transport reads the runtime
policy when sending, so connectors loaded before server startup cannot retain
an earlier `allow` setting. Generic intake has no outbound base URL.

One call site has an operator admission. The events client, and nothing else,
may reach the origin `OUTPOST_URL` names under `deny` (CF-bpxdzlff): it is
admitted when `serve`, `worker` or a CLI command starts, redirects from it are
refused, and a tenant-supplied URL equal to it is refused like any other private
address. `egress_private` in `ocmgr doctor --json` names it. The delivery
service's own outbound traffic has a separate boundary inside the events image,
described under [delivery egress policy](events.md#delivery-egress-policy).

PostgreSQL, Snowflake and S3 pieces use SDKs with raw TCP or HTTP transports that
do not pass through fetch. Every invocation of them — credential verification,
`sink test`, `sink backfill` and each delivery — is refused under `deny`;
metadata inspection remains available. A warehouse sink declares no key property,
so `sink verify` sends nothing to it and can still succeed under `deny`; that
proves the configuration, not that a delivery can run. Self-hosted instances whose
operator permits private egress can use them. A supported new piece version must
have its mapped operations' transport reviewed before it can run under `deny`.
Enabling these warehouse pieces under `deny` requires a network boundary; a
fetch wrapper cannot sandbox arbitrary JavaScript.

### Import and provider response budgets

Native JSON responses parsed by the shared reader have an 8 MiB decoded-byte
ceiling and a thirty-second body deadline. Connector-specific stricter limits
still apply. GitHub is the one wider limit: api.github.com responses may be 64
MiB with a two-minute body deadline. This established ceiling still covers
large REST pages; Discussion paging now fetches one root and at most 100
comments or replies per checkpoint. A page over the limit is refused on every retry. Discourse and Slack requests also have a thirty-second request
deadline, including verification without a caller cancellation signal.

Files staged under `OCMGR_IMPORT_DIR` are untrusted input. Slack export entries
are limited to 64 MiB each after decompression, checked both against metadata
and streamed bytes. ZIP directories are limited to 100,000 entries and 32 MiB
of metadata, including single-disk ZIP64 archives with standard fixed-size
trailers. Inconsistent counts, sizes, framing and ambiguous trailers are
refused before the ZIP parser materialises entries. `users.json` is one entry
and passes 64 MiB at around 30,000 members. An operator can raise the two
limits with `OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES` (up to 512 MiB) and
`OCMGR_SLACK_EXPORT_MAX_ENTRIES` (up to 1,000,000); the 32 MiB directory budget
is fixed, and unset values keep the defaults, which is what the hosted instance
runs. Do not split a large export into a second `slack-export` connection: each
connection keeps its own identities, so everyone in both halves appears twice.
For a workspace past these limits, use the Slack Web API connector (`slack`),
which pages the member list instead of reading one file and also brings the
email addresses an export lacks. CSV records are limited to 1 MiB and 512
columns; one page holds at most 16 MiB of field bytes. Reduce `rowsPerPage` if
the page limit is exceeded. Some CRM exports are wider than 512 columns:
`OCMGR_CSV_MAX_COLUMNS` raises the column limit (up to 16,384), and the 1 MiB
record limit still applies to each row. These limits apply to verification,
inspection and ingestion, including CLI. Verify the change with
`ocmgr connection verify <connectionId> --json`.

## Planner statistics after a new workspace import

A workspace absent from the most recent `ANALYZE` can be estimated at one row
under tenant isolation even after importing thousands of accounts. A nested
loop chosen for that estimate can then be much slower than its plan predicts.
Migration 0120 sets `autovacuum_analyze_scale_factor = 0.02` and
`autovacuum_analyze_threshold = 50` on members, identities, identity_keys,
identity_key_counts, review_items, activity_events, observations and links.
This reduces the autoanalyze trigger from roughly 10% to 2% of each shared table,
plus 50 changed rows. It does not guarantee immediate statistics for a small
workspace in a very large table, or while autovacuum is disabled or busy.

After a large initial import, an operator with the database owner connection
can refresh immediately (outside a tenant transaction):

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'ANALYZE public.members, public.identities, public.identity_keys, public.identity_key_counts, public.review_items, public.activity_events, public.observations, public.links;'
```

Verify the configured thresholds and the last analysis times:

```sql
SELECT c.relname, c.reloptions, s.last_analyze, s.last_autoanalyze
FROM pg_class c JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE c.relname IN ('members', 'identities', 'identity_keys', 'identity_key_counts',
  'review_items', 'activity_events', 'observations', 'links');
```

The app role cannot run owner maintenance. Keep autovacuum enabled; the tuning
improves how soon statistics catch up without adding maintenance to every page
transaction or widening tenant-role grants.

### Instance judgment configuration

The operator stages `TYPESAFE_API_KEY` as an app secret on the API and workers.
Agents never read or move the legacy workspace vault key. Without the secret,
judgment and tone remain off. `TYPESAFE_JUDGMENT_MODEL` optionally pins a model;
`OCMGR_JUDGMENT_CAP_CALLS` is the monthly allowance per workspace and purpose
(default 20000; zero sends nothing). Run `ocmgr doctor --json` to verify the
key by listing models, without sending community data.

**Only the owner runs these steps.** On
the Compose stack, add a `TYPESAFE_API_KEY=...` line to `deploy/.env` with an
editor (never `echo` the key, so it stays out of shell history), lower the
`OCMGR_JUDGMENT_CAP_CALLS` line to `100` for a first trial, recreate the app,
and prove it:

```sh
grep -c '^TYPESAFE_API_KEY=' deploy/.env
docker compose -f deploy/docker-compose.yml up -d --force-recreate app
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
docker compose -f deploy/docker-compose.yml exec -T app ocmgr usage --workspace "$OCMGR_WORKSPACE" --json
```

The `grep -c` prints `1` without printing the key. Doctor's `judgment` check
must be `ok` ("Provider key accepted; ..."); in the usage result
`judgment.hasKey` and `tone.hasKey` must be `true`.

### Scoped organisation rebuild cost

A profile refresh rebuilds organisations for its member scope, but also walks
all reverse `members.merged_into` ancestors (CF-prqpeqgn). Old members can still
hold organisation memberships after queued merges, including behind an
intermediate member with none; stopping at that intermediate would leave stale
company counts. Consequently a small scope is not a bound on work when that
member has a long merge history. The reverse walk is indexed, but every
ancestor is visited under the workspace lock. Run a planned full
`ocmgr organisations rebuild --workspace <id> --json` during a quiet period to
reconcile stale memberships; this does not remove the historical ancestor
chain or promise faster subsequent walks. Avoid repeated profile rebuilds as a
latency workaround. Eliminating the walk requires recording pending membership
moves or maintaining a closure, beyond a LOW optimization; do not truncate it
and silently leave stale organisations.

## Public demo workspace

Create and seed a workspace, then set `OCMGR_DEMO_WORKSPACE` to its UUID in the
server environment and restart the API. Link your marketing button to `/demo`.
Visitors enter an email and receive the normal magic link (`SMTP_URL` and
`OCMGR_MAIL_FROM`); consumption adds them as viewers and opens that workspace.
Existing memberships retain their role. Test with a new email address: the
header should say **View only**, writes should return 403, and Settings → Access
should offer the workspace's MCP URL. Unset the variable and restart to disable
both demo routes and self-join; links already sent cannot join after it is disabled.
This does not change billing or seed the demo's community data.

By default, the demo instance's sign-in page remains eligible for indexing.
Other hosted instances (`OCMGR_HOSTED=1` without a nonempty
`OCMGR_DEMO_WORKSPACE`) send `X-Robots-Tag: noindex, nofollow` on HTML served by
the web UI, including sign-in, SPA routes, other HTML files, server-rendered
auth/consent pages and HTML errors. HEAD requests carry the same header. This also covers auth pages
when no SPA build is served. JSON errors, API/JSON responses and non-HTML
assets keep their existing headers and cache policy.

Demo detection uses the server environment, never the request's Host or
forwarded headers. The exemption covers the entire instance, not just `/demo`:
leave `OCMGR_DEMO_WORKSPACE` unset on customer cells. A mistakenly copied demo
setting would exempt that instance too. `OCMGR_NOINDEX=1` forces noindex even
with a demo workspace; `0` explicitly permits indexing. Restart after changing
these settings.

Self-hosted installs keep their existing default: they do not add this header
unless `OCMGR_NOINDEX=1` is set. Set it for a private self-hosted deployment;
public deployments can retain the default. This is a crawler instruction and
does not replace authentication or guarantee removal from search results.
HTML cache directives, CSP, HSTS and other security headers are unchanged.

Check the sign-in response after restart:

```sh
curl -sI -H 'Accept: text/html' "$OCMGR_PUBLIC_URL/"
```

Expect `X-Robots-Tag: noindex, nofollow` on a customer cell, and no added header
on the demo or a self-hosted instance using the default. Tracked-link hosts and
the instance's `/l/` routes keep their own crawler policy on every instance.

## Hosted cell directory

The separate control plane at `https://login.ocmgr.com` (private, in OCMGR's operations repository) routes
sign-in by email and forwards verified Polar webhooks to full customer instances
at `https://<slug>.ocmgr.com`. It has its own database and image; deploying it
is an operator decision, separate from this product stack.

A cell behind it sets two variables. `OCMGR_POLAR_FORWARD_SECRET` (printed once
by `cells add`) authenticates Polar forwards and the directory's
`POST /webhooks/control/sign-in`, which sends this cell's magic link to an
address the directory routed here, plus `POST /webhooks/control/sso-domains`.
The directory pulls verified, enabled SSO domain routes every five minutes and
offers each matching active cell on central sign-in; failures retain routing
hints for at most 24 hours. See the control-plane page for the operator
`sso-domains list|sync` commands and response bounds. `OCMGR_CELL_COOKIE_DOMAIN=ocmgr.com` lets a
signed-in cell leave a `datum_workspace` cookie naming its host, so the
directory can offer "Continue to <host>" to a returning browser. Self-host
installs set neither and mount neither.

## Telemetry

Application metrics are off by default and never send anything to OCMGR.
Choose either recipe, or both. Start with `DATABASE_URL` configured and use
`ocmgr doctor --json` to verify reachability and database-statistics visibility.

To scrape with your own Prometheus, enable a separate private listener:

```sh
OCMGR_METRICS_PORT=9464 ocmgr serve --embedded-worker
```

Verify from another terminal:

```sh
curl -fsS http://127.0.0.1:9464/metrics | grep datum_queue_jobs
```

The default bind is `127.0.0.1`. `OCMGR_METRICS_HOST` can bind your private
network interface instead. Compose does not publish this port; a Prometheus
container on the Compose network can scrape `app:9464` when the app is
configured with `OCMGR_METRICS_HOST=0.0.0.0`. Fly prepare output configures
private scraping on port 9464 with host `::` for app, worker and pieces.

To push to an OTLP backend, set `OTEL_EXPORTER_OTLP_ENDPOINT` to its HTTP base
URL. For an operator-run collector on localhost port 4318:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 ocmgr serve --embedded-worker
```

Metrics go to `/v1/metrics` using HTTP/protobuf every 60 seconds. Credentials
belong in the protected `OTEL_EXPORTER_OTLP_HEADERS` environment variable;
never put them in a command line or commit them. `OTEL_METRIC_EXPORT_INTERVAL`
changes the interval in milliseconds. Traces go to `/v1/traces`, or verbatim to
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. `OTEL_TRACES_EXPORTER=none` disables
traces; `OTEL_METRICS_EXPORTER=none` disables only OTLP metrics and leaves
Prometheus available. Sampling defaults to 10% plus errors and local roots
lasting at least 2 s, decided in process when the root ends. Request and job
logs include trace IDs. Incoming HTTP traceparent is ignored and vendor
requests receive no tracing headers. SQL text stays off unless explicitly
opted in for synthetic data.

### Outbound publication batches

`events.sweep` discovers candidate workspaces with one seek per workspace in
`outbound_publications_claimable_idx`, without walking their event backlogs. It enqueues
two `events.publish_drain` lanes per workspace. A drain claims up to 32
eligible unowned rows, oldest first, with `FOR UPDATE SKIP LOCKED`, then publishes
in chunks of sixteen and repeats without another sweep. Each lane can have one
active job and one waiting successor across workers. Drains, explicit-ID batch
jobs and individual retries share thirty-two publication slots per process, two
full chunks. Both chunks of a page can run concurrently. Each chunk reserves
attempts and reads current payloads in one statement. After sending, it settles
successful and failed deliveries in batches and records eligible MCP deliveries.
A database error falls back to per-event processing. Network calls run outside
tenant transactions.

After about ten seconds (checked between chunks and after waiting for slots), or on abort, a drain releases
unattempted remaining claims and enqueues its lane again. An already waiting
lane coalesces successfully. Ready lane-0 jobs have priority over lane 1, including
wakeups; creation order breaks ties within a priority. Lane 1 is extra throughput
and may wait while first lanes are ready. Free drain slots poll every two seconds,
including the NOTIFY backstop, so a consumed notification cannot leave them idle for 30 seconds.
Explicit-ID continuations carry up to 25 IDs so older workers can process them
during rollout. They retain capped rows and attempted remaining rows;
`member.redacted` is never deferred by a usage cap. Explicit-ID jobs keep their
60-second slices. A retry first resumes unfinished claims belonging to its own
original job ID, including dead-letter redrive, before taking fresh work.

Cron and self re-arm share `events.sweep:scheduled` with a five-second
`singletonSeconds` throttle; re-arm can take the next slot when cron took the
current one. Completed jobs consume the slot too. The existing `singleton`
queue policy and zero retries are unchanged; queued sweeps can still accumulate
when a sweep outlasts its slot. Direct sweep requests remain unthrottled. Only history
preparation and the destination boundary walk re-arm the sweep; publication
backlogs sustain themselves through drain lanes. Discovery may offer a workspace
whose only pending rows are already owned or stopped; its drain simply finds
no eligible fresh work. This avoids filtering through a whole backlog to decide
whether a workspace should be offered.

Retryable failures become individual `events.publish` children. A child atomically
replaces the batch's owner ID with its own; duplicate children cannot spend an attempt. The
batch stays unfinished until handoffs are acknowledged. Nine total attempts and
the existing jittered exponential waits are retained. After three hours without
a claim, unfinished owners below the attempt limit are reclaimed; permanent
refusals and exhausted rows still need explicit recovery.

Fresh drain claims also require `attempts = 0 OR publish_claimed_at IS NOT NULL`.
This admits attempted stale-owner releases, but leaves attempted events released
when delivery was turned off to explicit `ocmgr events publish` recovery.

## Workspace limit

Managed customer cells set `OCMGR_MAX_WORKSPACES=3`, counting the first workspace
and every additional workspace on the instance. Self-host installations leave it
unset for unlimited workspaces, or set a positive integer to impose a limit.
After changing it, restart the services and run `ocmgr doctor --json` to validate
configuration. Owners can create additional workspaces from an active workspace;
a refusal at the limit names `OCMGR_MAX_WORKSPACES` and its current value.

### Hosted vendor app return URLs

On a hosted cell, set `OCMGR_OAUTH_RELAY_URL=https://login.ocmgr.com` together with
`OCMGR_CELL_SLUG` equal to its control-plane `cells.slug`. The URL must be an HTTPS
origin without a path, query, fragment or credentials. Loopback HTTP is accepted
for tests. The directory slug starts with a letter and contains up to 63 lowercase
letters, digits and single internal hyphens. Run `ocmgr doctor --json` to verify the pair.

Datum's GitHub, Slack, Discord, HubSpot, Typeform and Calendly instance apps then
send the relay origin plus the cell's own callback path as their return URL, for
example `https://login.ocmgr.com/connect/github/callback` or
`https://login.ocmgr.com/connect/piece%3Ahubspot/callback`, on both the authorize
and the token-exchange leg. GitHub's Setup URL also points to the relay
(`/connect/github/setup`). The relay itself is part of the private control plane
(ocmgr-internal `docs/control-plane.md`). The directory returns the browser to
the active cell; that cell still checks its own session-bound, single-use state.
Starting a GitHub installation sets the relay's `datum_oauth_cell` cookie and a
per-cell pending marker on `/connect/github/setup`. Both expire in ten minutes
and require a shared registrable domain. If GitHub omits state while another
cell has a pending installation, the cell asks the admin to retry. A stateful
return can still complete. Deploy the control-plane relay before enabling either
setting on a cell.

Leave both settings unset on self-hosted instances for the existing behavior.
Customer-owned apps and GitHub/Slack manifest creation retain the cell's callback,
as do PostHog CIMD and dynamic MCP registration. Webhook routing is unchanged.
