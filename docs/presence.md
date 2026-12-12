# Community presence

Presence answers “who visited without contributing?” using observed source data. It does not establish who read a particular post, how long somebody read, or why a member stopped visiting.

The Presence sidebar view and member overview show dated “Visited community” summaries. Multiple views and account claims produce one displayed member/community/day. Contributions remain separate: presence never writes activity events, creates identities, affects matching evidence, starts paid enrichment or sends ordinary Slack activity notifications.

## Enable a source

First import accounts using the existing connection. Presence resolves exact external account IDs within that connection. It never matches a browser identifier to an email.

For an existing Discourse connection:

```sh
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr presence configure <connectionId> --json
ocmgr presence sync <connectionId> --json
ocmgr presence list --connection <connectionId> --json
```

Each sync reads one admin-users page; repeat until `complete: true`. A running worker repeats the walk hourly, checkpointing independently of contribution backfill. It reads `last_seen_at`, records only the observed day and never invents intermediate visits. Enable this before the period you want to measure. After a failed sync, the worker waits at least five minutes, then half the time since the first failure, capped at 24 hours between attempts. The minute sweep sends the next due poll; queue load can delay it further. Rate limits keep the provider's Retry-After delay (bounded to one minute through 24 hours) without starting or clearing the failure history. While presence is enabled, a failed sync makes the connection's health `attention` with reason `presence_failed` and `since` set to the first failure, unless a stopped connection or a higher-priority health reason takes precedence. A successful page or configuring presence off or on clears that history. Resuming or reconnecting the connection, or changing its settings or credentials, makes a failing source due at once rather than after the rest of its backoff. Missing accounts need the ordinary account import before retrying presence.

After fixing the forum or its credentials, run `ocmgr presence sync <connectionId> --json` to retry immediately without waiting for the worker. Reconnecting, resuming or changing settings or credentials makes an enabled, failing Discourse source due for the next worker sweep; it preserves the page cursor and failure history until a poll succeeds. Saving unchanged settings or credentials does not wake it, and healthy sources and rate-limit delays without a failure history keep their schedules. Automatic polling still waits while the connection is paused, disconnected or needs reauthorisation. Manual syncs bypass the delay and also record failures. A dry run does not change the failure history. Configuring presence on again also makes it due immediately, but restarts the page walk.

For the existing PostHog piece connection, import persons, then select the exact community hostname:

```sh
ocmgr ingest <posthogConnectionId> --json
ocmgr presence configure <posthogConnectionId> --host forum.example.com --json
ocmgr presence list --connection <posthogConnectionId> --json
```

The existing PostHog poller now accepts [identified](https://github.com/PostHog/sdk-specs/blob/main/openspec/specs/identify/spec.md) `$pageview` records on that host: `properties.$is_identified` must be `true`, and `distinct_id` must resolve to an imported `id:<distinct_id>` account. Aliases that do not resolve are reported rather than guessed. URL paths, queries, page titles and bodies are discarded. Anonymous pageviews and browser housekeeping events are excluded from contribution activity even when presence is disabled. Other custom PostHog events retain the existing activity mapping. These restrictions intentionally trade completeness for reliable account attribution.

Sources → Community presence exposes the same enable/pause and host configuration. A community host is fixed once configured; use another connection for another community. Pausing keeps recorded history. A source's “last received” timestamp records successful processing, not proof that every visit was collected; a stale source and failed collection are visible.

## Circle snapshots

Enable **Collect presence** on the saved Circle source, or run `ocmgr presence configure <circleConnectionId> --json`. The next ordinary Circle import reads `last_seen_at` alongside members, without extra API requests. Daily reconciliation controls automatic cadence and remains off by default. `presence sync` is the Discourse-specific worker, not the Circle path.

Circle mode records only the reported UTC day, never intervening days or anonymous browser activity. Null, invalid and future timestamps are omitted. Existing source opt-in, known-account resolution, pause, tenant isolation and erasure apply. Legacy Circle push-mode sources are promoted when explicitly configured again without moving their host.

## Push known-account presence

Use a server-held workspace API key with write scope; never embed it in a browser. Enable the existing connection first. Supply exact source account IDs, not member IDs or emails.

Create `presence.json` containing:

```json
[
  {
    "externalId": "42",
    "day": "2026-09-01",
    "basis": "event",
    "firstAt": "2026-09-01T10:00:00.000Z",
    "lastAt": "2026-09-01T10:30:00.000Z"
  }
]
```

```sh
ocmgr presence push <connectionId> --file presence.json --dry-run --json
ocmgr presence push <connectionId> --file presence.json --json
ocmgr presence list --from 2026-09-01 --to 2026-09-02 --quiet --min-days 1 --json
```

At most 1,000 records per push. `event` means an observed visit; `last_seen` means a snapshot. Both require timestamps in the given UTC day. `daily_active` means a source-reported active day and must omit timestamps, since the report does not establish visit times. Future observations are rejected.

Counters report received records, changed daily rows, unresolved account records and erased records. Repeating an extract does not add visit days. A page and its checkpoint commit together. Importing an unknown account later and retrying the same extract can resolve it.

The API equivalents are `POST /v1/presence/sources`, `POST /v1/presence`, `POST /v1/presence/sync` and `GET /v1/presence`. The MCP tools are `configure_presence`, `push_presence`, `sync_presence` and `list_presence`. Configuration and sync require admin; collection requires write. The local CLI operates under database-owner authorization. Reads accept connection/member, inclusive UTC date bounds, minimum days and quiet filters; copy `nextCursor` into `--cursor` or the REST `cursor` parameter. Read at most 366 days per request.

The **first page** of a read also carries `perDay`: one `{day, members}` row per UTC day of the window, counting the distinct people the same filters select, over the **whole window** rather than over the page. A day nobody was observed on is absent rather than zero, because an unobserved day is unknown. It is what the web UI's column chart draws, and it saves a `--json` caller paging a year of rows to find the shape of one. A read that passes a `cursor` omits it: the answer is the same on every page of the same window, so recomputing it per page was a second scan of the window for bytes the caller already had. Ask without a cursor to get it back.

In the web UI presence is a view of Activity — **Activity → Presence**, or `/activity?view=presence` — rather than a screen of its own; `/presence` redirects there. A source's collection is switched on from that source's own page under **Sources**.

## Summaries, people and CSV

```sh
ocmgr presence summary --from 2026-09-01 --to 2026-09-30 --json
ocmgr presence list --by person --sort days --from 2026-09-01 --to 2026-09-30 --json
ocmgr presence export --out presence.csv --from 2026-09-01 --to 2026-09-30 --json
```

`get_presence_summary` (`GET /v1/presence/summary`) counts distinct observed
people, and averages the distinct daily visitor counts over **observed days
only**. `averageDay` rounds that mean to an integer; `stickiness` divides that
integer average by distinct people. Both are null without observations.
`stickinessPrevious` uses the immediately preceding inclusive window of equal
length, and is null when that window has no observations. The quiet count is
people with no contributions in at least one community where they were observed
in the selected period. `teamExcluded` counts distinct staff observed in that
same window; `--include-team` includes them and returns zero excluded.

The source and range options narrow those KPIs, the daily chart and the people
list. Cohorts deliberately stay workspace-wide and use fixed windows:
Regulars have at least 10 observed days in 30 days; Lurkers at least 3 in 30 days
and no activity in 90 days; Not observed lately were last observed outside
14 days but within 44 days. The returned `filter` is the exact segment filter
used for each count, ready to save through `create_segment`. Samples contain
at most five names and visit counts, never email addresses. Lurkers' activity
filter includes joins and membership events, unlike the quiet KPI's contribution
count; this difference is intentional. `--include-team` also applies to cohorts.

`list_presence --by person` returns `people` (and an empty `days` array). Each
row is one member/community with its complete sorted array of observed dates.
Missing dates are never filled. Sort by `last_seen` (default), `days` or
`contributions`, descending, with connection/member IDs breaking ties. Copy
`nextCursor` with the same filters and sort; changing them requires a fresh
page. Existing daily paging, `--quiet` and `--min-days` remain available.

`export_presence` (`GET /v1/presence/export`) requires admin because it exports
names. The REST response is `text/csv`; CLI and MCP return `{path, rows}`. CLI
requires `--out` and refuses to overwrite an existing file. MCP writes a private
server file, removed by the existing 24-hour export sweeper. Every export walks
bounded pages, with a separate tenant transaction for each. Columns are
`member_id,name,community,days_visited,contributions,first_day,last_day`;
community is the connection name. No emails or message text are exported.
All three reads default to today and the preceding 29 UTC days, with inclusive
bounds and a maximum of 366 days, and exclude team unless requested.

## Interpretation and segments

The checkbox is labelled “Visited without contributing”; `quiet` remains the API and CLI term. “Quiet” means presence with zero recorded contribution events **in that same connection and selected period**. It does not mean inactivity everywhere, nor does it establish that the contribution source is complete. Known membership, join, suspension and activation events are excluded from the presence view's contribution count. Other custom connector events retain their source meaning; inspect Activity for the exact events.

Segment fields `contact.last_visited` and `contact.visited_days_30d` work across configured communities. The latter counts distinct UTC days including today and the previous 29 days, not pageviews or sessions. Combine with an existing activity filter to select observed visitors with no recorded activity. Zero observed days is not evidence of absence. The hourly segment refresh expires time windows as usual.

Daily rows follow their source identity through merges and splits. Human corrections do not rewrite source history. Erasure clears timestamps, hides presence and retains structural tombstones that cannot be restored by a retry. The erasure audit blocks all later extracts for the same external account ID, including later days and days not previously imported. ADR 0016’s 2026-09-25 amendment makes erasure permanent; a returning person needs a genuinely new source external ID, ingested as a new identity first. Suppressed presence records count as erased.

There is no raw pageview staging or pageview-count ledger to retain.

## The map's k-anonymity floor

Home's activity map is not presence data — it aggregates `location_city` and `location_country` profile observations to gazetteer areas — but it is the one screen that draws a person's *where*, so its floor is written down here.

**A city area is drawn only when at least three active members are in it.** Below that the area merges into the country dot for the same country, adding its members to it. When no country dot is on the map — one exists only when somebody's profile named a country and no city — the area is left off entirely rather than placed at an invented position. The map no longer prints the sentence saying how many areas went each way; `applyLocationFloor` still returns both counts, and this page is where the rule is written down. Country dots are never folded: a country is already the coarser answer.

Three is the smallest floor at which a dot cannot be one person or one pair. `LOCATION_FLOOR` in `apps/web/src/lib/pulse.ts` is the value, and `applyLocationFloor` is the rule; `apps/web/test/pulse-map.test.ts` holds it.

This is a **display** rule, not an access rule. `/v1/stats?pulse=true` still returns areas as counted, and the same authenticated reader can already see a member's city through `get_member --fields profile`. What the floor buys is that a dashboard on a shared screen cannot say "one active member, in Munich" about somebody the room can then name.

## Verify changes locally

```sh
pnpm test -- presence
pnpm --filter @ocmgr/web build
OCMGR_PRESENCE_VISUAL=1 pnpm exec vitest run --project @ocmgr/api presence-visual
```

The optional browser check uses real auth and a temporary seeded Postgres, verifies the quiet filter and writes `apps/web/screenshots/live-presence.png`. It requires the Playwright Chromium browser.

## Slack and other communities

This model is not web-only. Slack's [ordinary presence API](https://docs.slack.dev/reference/methods/users.getPresence/) reports active/away, which cannot establish a visit to a community channel. OCMGR does not turn the green dot into community participation.

Slack's [admin analytics endpoint](https://docs.slack.dev/reference/methods/admin.analytics.getFile/) provides daily member activity (reading or posting) and aggregate public-channel readership. It requires privileged user-token access and account/plan capability checks (Enterprise Grid). Aggregate channel viewer counts do not reveal which members read that channel. There is no automatic Slack analytics extractor; a workspace that is not on Grid has the member analytics export instead, and the importer below reads it. Never attribute organization-wide activity to a particular channel.

### Import Slack's member analytics export

Slack's member analytics CSV (**Admin → Analytics → Members → Export**) is the
only place a workspace off Enterprise Grid can see who read without posting. It
is one row per member for the date range chosen in Slack. `import_slack_analytics`
turns it into presence for the Slack connection's **existing** accounts (ADR
0030's 2026-10-03 amendment):

```sh
ocmgr ingest <slackConnectionId> --json                         # the accounts first
ocmgr presence configure <slackConnectionId> --json             # presence on, mode push
ocmgr presence import-slack-analytics <slackConnectionId> --file members.csv --from 2026-09-21 --to 2026-09-27 --dry-run --json
ocmgr presence import-slack-analytics <slackConnectionId> --file members.csv --from 2026-09-21 --to 2026-09-27 --json
ocmgr presence list --connection <slackConnectionId> --from 2026-09-21 --to 2026-09-27 --quiet --json
```

`--from` and `--to` are the first and last UTC day the export covers, as chosen
in Slack. What each row becomes:

| Export | Days active | Recorded |
|---|---|---|
| exactly one day | ≥ 1 | one `daily_active` day on that day |
| a longer range | ≥ 1 | one `last_seen` on the row's last-active day, **when that day is inside the range**, with no visit time (the export states a date, not a time) |
| any | 0 | nothing (`inactive`) |

Nothing is recorded for the other days of a longer range: the export does not
say which they were, and presence never invents an intermediate visit. So for a
weekly export "who visited in the week" is exact, and "who visited on Tuesday"
is not answerable. A row active in the range whose last-active day falls after
it (an export whose last-active column is not bounded by the range, taken days
later) is counted as `outsideRange` and records nothing; export straight after
the period closes. Re-importing the same file adds no day (`changed: 0`).

**Columns.** Only three are read; everything else, the email and name columns
included, is ignored and never stored — an allowlist, so a column Slack adds
later changes nothing. No real export was in hand when the importer was built,
so the headers below come from Slack's documented member analytics columns and
are matched after lower-casing and dropping everything but letters and digits.
The first real file either parses or fails naming the column it lacked:

| Field | Required | Accepted headers |
|---|---|---|
| user id | always | `User ID`, `UserID`, `User Id`, `Member ID`, `Slack user ID`, `user_id` |
| days active | always | `Days active`, `Days Active`, `Active days`, `days_active` |
| last active | a range longer than one day | `Last active (UTC)`, `Last active`, `Last Active (UTC)`, `Last active date`, `last_active` |

`Days active (Desktop)`, `Last active (iOS) (UTC)` and the other per-platform
columns are different columns and are not read. A last-active cell is an ISO
date (a time after it is dropped) or Slack's `Sep 28, 2026`; a numeric
`09/10/2026` could be either day first and counts as `invalid` rather than
being guessed. Two columns matching one field are refused.

**Identity.** A user id is matched to an account the Slack connection (Web API
or export) already holds. An unknown id is counted as `unknown` and never
created; no identity, member or matcher evidence comes from the export. The
import's `warnings` say how many, in words, and it does not leave the presence
source in error: an export routinely names guests, deactivated accounts and
bots the connection never held, so an import with unknown ids still clears the
source's last error (a pushed or polled record with one still sets it). An
erased account's rows are refused (`erased`) on every day, as every presence
write is.

**Where the file may be.** At a terminal, any path. Over REST
(`POST /v1/presence/slack-analytics`, write scope) and hosted MCP
(`import_slack_analytics`), the file must already be inside `OCMGR_IMPORT_DIR/<workspaceId>`,
as CSV imports are; anything else, `..` included, is refused naming the import
directory. `dry_run` (`--dry-run`) reports what would be recorded and writes
nothing.

The output counts `rows`, `active`, `inactive`, `outsideRange` and `invalid`,
names the header each field matched in `columns`, and carries
`push_presence`'s `received`, `changed`, `unknown` and `erased`. When a count
means the visitor numbers are short — `outsideRange` above zero (an export
taken too late: export straight after the period closes) or `unknown` above
zero (ingest the Slack connection first) — `warnings` says so in words, and the
CLI prints each one on stderr as well. The weekly
scorecard's `visited` and `visited_without_posting` lines read the result
through `analytics.presence` (`docs/analytics.md`).

There is no new browser SDK or anonymous-person identification in this release. Customers can use their existing analytics or server instrumentation to send known-account presence. An authorized customer pilot is still needed to establish each source's real-account coverage.
