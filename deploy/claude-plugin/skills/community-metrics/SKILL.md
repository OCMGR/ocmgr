---
name: community-metrics
description: Answer community reporting questions with tenant-scoped analytics SQL, saved reports and themed chart exports. Use for active members, cohorts, reactivation, responsiveness, contributor funnels, segment movement, organisation coverage or source mix.
---

# Community metrics

Read `ocmgr analytics describe --json` first. Check the returned views, column
sentences, limits and `personal_data_enabled`. Use only these views; never
request base-table privileges. A member is a canonical person, not an account.
Every definition below excludes team unless the user explicitly asks otherwise.

Prefer `get_metric` for tested aggregate chart rows and `workflow_chart` on MCP.
At a terminal: `ocmgr analytics metric active_members --start 2026-08-01 --end 2026-09-01 --grain week --json`;
verify `team:false`, `truncated:false`, the returned units and notes. Use the
[community-dashboards skill](../community-dashboards/SKILL.md) for artifact panels.
Recipes below are generated copies of `packages/engine/src/metrics/recipes.ts`;
edit that source and run `pnpm exec tsx scripts/generate-metric-recipes.ts`.
The repository test rejects SQL drift. Both recipes and the tool exclude
classified bots by default; `get_metric team:true` includes staff and bots.

## Definitions

- **active member** — Distinct canonical people with at least one contribution in the period; excludes team. SQL: [sql/active-member.sql](sql/active-member.sql).
- **new vs returning** — Active people split by first_seen within the period or before it; joining alone is not activity. SQL: [sql/new-vs-returning.sql](sql/new-vs-returning.sql).
- **retention cohort** — First-seen UTC month defines the whole cohort; retention is its people active in the selected UTC month, including zero-activity cohorts. SQL: [sql/retention-cohort.sql](sql/retention-cohort.sql).
- **reactivated** — Active in this period after a whole inactive prior period and at least one contribution before the gap; new arrivals cannot reactivate. SQL: [sql/reactivated.sql](sql/reactivated.sql).
- **responsiveness** — Median seconds from the first non-team post in each known thread to its first later team reply. Only answered threads enter the median. Coverage excludes reactions, registrations and attendance. SQL: [sql/responsiveness.sql](sql/responsiveness.sql).
- **contributor funnel** — At least one event, at least two events, and activity in at least three distinct UTC weeks in the period; sustained is a documented threshold. SQL: [sql/contributor-funnel.sql](sql/contributor-funnel.sql).
- **segment movement** — Distinct non-team people entering or leaving each segment in a UTC week; repeated transitions of the same kind that week count once. SQL: [sql/segment-movement.sql](sql/segment-movement.sql).
- **organisation coverage** — All non-team people grouped by derived organisation, including an unknown bucket; active counts rank organisations and coverage is the sum outside unknown divided by all people. SQL: [sql/organisation-coverage.sql](sql/organisation-coverage.sql).
- **source mix** — Distinct active non-team people per source; a person on two sources counts in both, so these counts are not additive. SQL: [sql/source-mix.sql](sql/source-mix.sql).

A **contribution** is an `analytics.activity` row with `is_contribution` true:
every recipe that counts active, contributor, returning or reactivated people
filters on it, so a channel join or an account event is never activity. When
you adapt a recipe or write a new count of active people, keep
`and is_contribution`; never spell out a list of types instead. The rollups
`analytics.daily_activity` and `analytics.member_months` count every activity
type, joins included.

## Parameters and coverage

Times are UTC, start inclusive and end exclusive. Every two-parameter recipe
uses `$1` = start and `$2` = end. Retention uses `$1` = first day of the activity
month. Reactivated uses `$1` = gap start, `$2` = current start, `$3` = current end;
choose consecutive equal-length periods. Bind JSON params by position, e.g.
`{"1":"2026-08-01","2":"2026-09-01"}`. Never interpolate input into SQL.

Retention's current month is in progress; future cells stay blank. First seen
means first observed by the connected sources, not a known lifetime join date.
Responsiveness uses connection-scoped opaque `thread_id`, never title equality;
unknown threads are omitted, unanswered threads are counted but have no response
time. No answered threads means null, not zero. Fixture threads belong to one
identity, so the unchanged synthetic fixture correctly has no team responses.
Organisation assignment is derived; multiple organisations select the lowest
UUID, and employees is unknown without domain-matched BYO enrichment. Source
mix is connector kind, not connection. Rollups may lag by one hourly refresh;
merges, erasure and current team classification still apply immediately.

## Describe → query → save → run → PNG

Run from the checkout, with `OCMGR_WORKSPACE` and `DATABASE_URL` set for the
intended workspace. On Compose, prefix commands with
`docker compose -f deploy/docker-compose.yml exec -T app`.

```sh
ocmgr analytics describe --json
ocmgr analytics query 'select count(*)::int as members from analytics.members where not is_team' --json
```

**Check:** `views` is non-empty, every entry has `columns`, and it includes
`analytics.members` (the view the query reads); the query has one numeric count,
`truncated: false`, and the echoed SQL says `not is_team`.

Adapt a recipe with its SQL as data and a definition saying exclusion + window.
Use `@file` for saved SQL/specs; for ad-hoc recipe queries use
`ocmgr analytics query "$(cat path/to/recipe.sql)" --param 1=2026-08-01 2=2026-09-01 --json`.
The CLI binds parameter values; command substitution reads your local SQL file.

```sh
ocmgr reports create 'Active people' --sql @deploy/claude-plugin/skills/community-metrics/sql/active-member.sql --params '{"1":"2026-08-01","2":"2026-09-01"}' --description 'Not team · August 2026 · at least one contribution' --chart '{"data":{"name":"rows"},"mark":"bar","encoding":{"y":{"field":"members","type":"quantitative"}}}' --json
ocmgr reports list --json
ocmgr reports show <reportId> --json
ocmgr reports run <reportId> --json
ocmgr reports run <reportId> --format png --out active-people.png --force
```

`--out` never replaces a file that is already there unless `--force` is given
(it is, above, because a re-run writes the same path); the file is 0600.

**Check:** the listed/shown ID matches the creation result, SQL and parameters
are intact, run rows match the ad-hoc recipe, and the output file is an 800×450
PNG. Do not claim a report is created or exported until these checks pass.
Pin only reports the user wants on Home (`reports update <id> --pin`); six is
the maximum. Chart data is always `{name:"rows"}`; choose marks and field
encodings, with `--palette categorical|sequential|diverging` and `--theme dark`
on run. External data, expressions and authored colours are refused.

The MCP equivalents are `describe_analytics`, `run_query`, `create_report`,
`get_report`, `run_report`. PNG returns image content beside rows. Reads need
`read`; create/update/delete need `write`. Do not send an exported image to
Slack or email unless the user asks for that delivery.

Use the top-level `caption` from `run_report` to describe this run when present.
The saved `report.description` can still name the rolling window after a date
override. Never write the run caption back to the saved report.

For monthly `new_members`, count a contributor as new only if a connected
source first saw them in the selected part of that month. For a window starting
15 November, someone first seen on 14 November who contributes on 20 November
counts as returning. If the caption flags an earlier definition, use
`get_metric` to check the current split before quoting it.

## Diagnose and verify

A timeout or high cost means narrow the period or aggregate through
`analytics.daily_activity` / `analytics.member_months`. Do not raise the 5-second
or 10,000-row limits. CSV exports the same capped rows; narrow the query for a
complete result. For stale rollups run `ocmgr profiles rebuild --json`, then
repeat the same query; inspect `ocmgr jobs ls --queue analytics.refresh --json`
for the hourly worker. Report the exclusion, UTC window, source coverage and
refresh lag with every number. The full contract is `https://ocmgr.com/docs/reports/queries`.


## Weekly scorecard

Ask for the closed week's Monday and the segment name before running
[weekly-scorecard.sql](sql/weekly-scorecard.sql), with `$1` = UTC Monday date
and `$2` = segment name. Check that the named segment exists. The recipe returns
no rows for a non-Monday or an unfinished week. It reports segment members just
before the next Monday using membership intervals; `posted` (distinct people with
a recorded contribution that week, not counting channel joins and account
events), `visited` (distinct people with any observed
presence day that week, which is how readers who never post are counted),
`visited_without_posting`, and `active_members`, which is posted or visited;
`content`, threads posted that week by origin (`site` and `slack`) from
`analytics.threads`, and for a connection no thread fact describes, first-known
thread roots by source; and events by venue. Later segment
joins and departures do not alter the closed-week membership count. Merges,
erasure, corrections/backfill and current team classification still apply.

For multiple weeks use [event-scorecard.sql](sql/event-scorecard.sql), binding
start and end. Events group by UTC week of `starts_at` and venue, exclude
cancelled and future events, and include zero-registration events. Registrations
and attendees are distinct canonical non-team people **within each week/venue**,
so somebody attending two events in that group counts once in each people column.
Attendance rate divides these two people counts. No registrations means null.
Circle attendance counts workflow confirmations linked to the event, even when
received later. Coverage depends on the configured workflows and may be incomplete.
A Circle member counts only while `analytics.event_rsvps` says they are registered: their latest observed answer is yes, and a complete read of an upcoming event's roster has not stopped listing them.
Registrations may predate the week: the event start selects them. These are
cumulative facts, not a replay of what was known at report time. Venue follows
the source: a Luma event with `platform = 'unknown'` is an online event whose
meeting link Luma did not recognise, so it is in the `online` line; Luma's
`missing` (no location set) and any value Luma has not documented land in
`unknown`. Rows stored before
2026-09-30 with venue `unknown` for that platform are rewritten by the next
poll.

Always state the proxies: Luma `joined_link` means clicking the join link, not
confirmed participation. Content is exact for the threads a source describes —
today the Tightknit feeds on the Slack connection — and leaves out that
connection's channels with no feed; say so. Every other connection (a Slack
workspace without Tightknit, other sources) is the first-known-root proxy:
unknown roots are omitted. Readers reach
`visited` only through presence (`https://ocmgr.com/docs/activity/presence-imports`): for Slack, the member
analytics export imported with `ocmgr presence import-slack-analytics`. Say
which weeks have an import behind them, because a week with none reports zero
visitors, not zero readers. For a **weekly** export the visited count is exact
— a member active in the week has one presence day inside it — but the per-day
shape is not: the import records only each member's last-active day, never the
other days they were active, so do not chart presence by day from a weekly
export. A one-day export gives exact days. No seventh Home report is created. Present the values for the owner's existing sheet;
writing or sending the sheet requires the user's instruction.

For a compact chart preview, use `ocmgr reports run <id> --format svg --compact`.
It renders at 552 × 224 with axes and legends, without export framing.


## Complete chart calendars and cohort range

For chart series use the shared metric command: it fills each UTC day, Monday
week or month with zero counts. New/returning and entered/left include both
categories; source/segment groups come from the selected window. Medians without
answers stay null. The SQL files above are canonical aggregate recipes; the
shared compiler adds the calendar and presentation, so do not plot sparse raw
recipe results as if missing buckets were zero.

```sh
ocmgr analytics metric active_members --start 2026-08-15 --end 2026-11-01 --grain week --json > weekly.json
jq -e '.truncated == false and (.rows | length == 12)' weekly.json
ocmgr analytics metric retention --start 2026-08-15 --end 2026-11-01 --cohort-range window --json > cohorts.json
jq -e '.truncated == false and all(.rows[]; .cohort >= "2026-08-01")' cohorts.json
```

MCP `get_metric` accepts the same `cohort_range`: `window` is the retention
default and includes cohorts starting within the selected calendar months;
`all` widens to older cohorts. Membership uses the entire first-seen month,
including partial boundary months, while contributions stay within the dates.
