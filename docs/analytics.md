# Analytics

OCMGR provides definitions, guarded SQL and saved reports. Start with the schema
and turn a question into a query, then save the useful ones. The Reports screen
runs saved definitions; up to six pinned reports appear on Home.

## Describe → query → save → run → PNG

The [community-metrics skill](../deploy/claude-plugin/skills/community-metrics/SKILL.md)
contains the executable sequence and eleven SQL recipes. Set `OCMGR_WORKSPACE` and
`DATABASE_URL`, then:

```sh
ocmgr analytics describe --json
ocmgr analytics query 'select count(distinct member_id)::int as members from analytics.activity where not is_team and is_contribution' --format json
ocmgr reports create 'Contributors' --sql 'select source, count(distinct member_id)::int as members from analytics.activity where not is_team and is_contribution group by source' --description 'Not team · all recorded history · at least one contribution per source' --chart '{"data":{"name":"rows"},"mark":"bar","encoding":{"x":{"field":"source","type":"nominal"},"y":{"field":"members","type":"quantitative"}}}' --json
ocmgr reports show <reportId> --json
ocmgr reports run <reportId> --json
ocmgr reports run <reportId> --format png --out contributors.png --force
```

Check the returned ID, saved SQL and definition, `truncated: false`, the run's
rows and the 800×450 output image. `--out` writes the file owner-only (0600) and
refuses one that already exists unless `--force` is given, which replaces it
atomically. `--theme dark` and `--palette sequential`
select shared approved themes. `--format csv|svg|png` exports through the same
query guard. Add `--compact` for a 552×224 preview with axes and legends, without export framing (`compact: true` on `run_report` or its REST body). Home uses this
preview; full reports retain their guides and exact values. `reports update <id> --pin` then `reports list --json` proves a
Home pin; `reports delete <id>` soft-deletes it. Mutations support `--dry-run`.

REST: `GET /v1/analytics`, `POST /v1/analytics/query`, `/v1/reports` CRUD,
`POST /v1/reports/{id}/run`, and `GET /v1/reports/{id}.png` or `.svg`.
Image GETs accept URL-encoded JSON `params`, `theme`, `palette` and `compact` query values.
MCP: `describe_analytics`, `run_query`, seven report tools; a PNG is image content
beside its rows. Reads use read scope; only saved-definition writes need write.

## Metric definitions

All standard metrics exclude current team. Windows are UTC and half-open
(start inclusive, end exclusive). Parameters are positional `$1`, `$2`, `$3`,
bound with JSON keys `"1"`, `"2"`, `"3"` or CLI `--param 1=value 2=value`.
Source users and warehouse-sink users should implement these same definitions.

| Metric | Definition | Parameters |
|---|---|---|
| active member | Distinct canonical people with at least one contribution in the period; excludes team. | Start, end |
| new vs returning | Active people split by first_seen within the period or before it; joining alone is not activity. | Start, end |
| retention cohort | First-seen UTC month defines the whole cohort; retention is its people active in the selected UTC month, including zero-activity cohorts. | Activity month start |
| reactivated | Active in this period after a whole inactive prior period and at least one contribution before the gap; new arrivals cannot reactivate. | Gap start, current start, current end |
| responsiveness | Median seconds from the first non-team event in each known thread to its first later team reply; only answered threads enter the median, and coverage is reported. | Start, end |
| contributor funnel | At least one event, at least two events, and activity in at least three distinct UTC weeks in the period; sustained is a documented threshold. | Start, end |
| segment movement | Distinct non-team people entering or leaving each segment in a UTC week; repeated transitions of the same kind that week count once. | Start, end |
| organisation coverage | All non-team people grouped by derived organisation, including an unknown bucket; active counts rank organisations and coverage is the sum outside unknown divided by all people. | Start, end |
| source mix | Distinct active non-team people per source; a person on two sources counts in both, so these counts are not additive. | Start, end |

A **contribution** is a row of `analytics.activity` whose `is_contribution` is
true. Membership changes and account lifecycle events such as sign-ups, sign-ins,
onboarding and profile updates are excluded, including connector-specific names
such as `gradual.user_signed_up` and Bevy’s `community_joined`. Reactions count.
Every metric above that says active, contribution, contributor, returning or
reactivated counts contributions only, so a channel join a Slack
poll records is never activity. The list is one constant in the engine,
`NON_CONTRIBUTION_TYPES`, which `presence list` uses too; a repository test
fails if the view's copy differs from it. The rollups
`analytics.daily_activity` and `analytics.member_months` count every activity
type, joins included, so a metric read from them is "any activity", not
"contributions". `analytics.contribution_days` counts contributions only, and is
current rather than an hourly snapshot (see "Refresh and operation").

First seen is first observed by the connected sources. Retention includes all
people in each cohort, even those without activity; the current month is in
progress and future cells must stay blank. Reactivation requires a full inactive
gap, normally a calendar month. Sustained means three distinct active UTC weeks;
changing that threshold changes the definition and must be named in the report.

Responsiveness includes known threads only, starts with their first non-team
event, and measures the first later team reply before the report end. The median
excludes unanswered threads; `known_threads` and `answered_threads` show its
coverage. No answers means null. A title is not a thread key: the view exposes a
connection-scoped hash of the source's thread reference, never the raw reference.
The synthetic fixture's single-identity threads correctly produce no answers.

Organisation coverage includes an unknown bucket. For multiple derived
organisations the view selects the lowest UUID deterministically; this is not
an asserted employer preference. Headcount is nullable and requires BYO
provider evidence. Source mix counts overlapping people, so its rows do not sum
to a community total. Saved segment movement reports current canonical identity
and team classification over historical membership intervals.

## The view contract and boundaries

A member whose every account is classified as a bot (`classify_non_person_accounts`)
is in none of these views, and `is_team` means staff.

Sixteen views: `members`, `activity`, `segment_memberships`, `organisations`,
`segments`, `tags`, `connections`, `daily_activity`, `member_months`,
`usage_days`, `events`, `presence`, `threads`, `event_rsvps`,
`contribution_days` and `thread_firsts`, all under `analytics`. Use `describe` for every column's SQL type name and meaning.
No view exposes email, URL, handle, location, message body, connection config
(beyond the `connector` selector) or credentials. `members.display_name` is null unless the existing workspace
`events_include_personal_data` gate is on. Activity title is source metadata,
never body text. Disabling the gate takes effect on the next query.

Text metadata is masked in the views **before** SQL expressions, filters or
sorting can inspect it. Text without `@` stays unchanged. To cover quoted,
Unicode and multiple addresses conservatively, text containing `@` retains
only its first character (after leading quotes), `***@`, and the suffix after
the last `@`. Thus `alice@example.test` becomes `a***@example.test`; longer
titles and mentions containing `@` also lose their preceding context. Text
arrays are masked element by element and sorted by the masked values. Stored
source metadata is unchanged; analytics cannot reveal the original through
substring operations or comparisons. Query failures use fixed SQLSTATE
explanations rather than database diagnostics that might quote stored values.

The NOLOGIN/NOBYPASSRLS owner `ocmgr_analytics` reads base tables through their
forced tenant policies. Every view is `security_barrier`. The separate analyst
has SELECT only on those views and USAGE only on the analytics schema among
application schemas. The handle sets the workspace GUC, read-only transaction,
UTC, search_path, 5-second statement timeout and 16MB work_mem. PostgreSQL's
PUBLIC catalog/function grants still exist; the closed SQL AST allow-list is
the mandatory boundary for those. It rejects catalog relations, side effects,
arbitrary functions, writable CTEs, multiple statements and unknown syntax.
Invoker views were rejected because they require base-table SELECT on the
analyst. ADR 0032 records the design.

The row cap is 10,000 with an honest `truncated` flag; duplicate output names
require aliases. Caller-supplied SQL is refused when its EXPLAIN estimate exceeds
100,000. Named metrics compiled by `get_metric` and unedited, server-seeded
default reports have a ceiling of 10,000,000. All three paths have a five-second
statement timeout. Superseded saved default SQL uses the ordinary 100,000 ceiling
until `ocmgr reports restore-defaults --json` updates it.

Responsiveness uses a candidate-array subquery internally. That syntax is accepted
only for verified metric compiler output or a seeded default holding its exact
current SQL, independently of the cost ceiling. Pasting it into `run_query`,
creating a saved copy, or editing that SQL is refused with `USAGE`; use
`get_metric` or restore the default report. Its name, chart, pin and date parameters
can still be edited without changing its SQL.

Home’s fixed KPI query runs
through the engine’s tenant transaction: it reads activity in the two periods,
probes older contributions through current accounts, and probes older thread
starts by connection and thread. It accepts no caller-supplied SQL and follows
the same active-member, team, classified-bot and erasure rules as these views,
with the same five-second statement timeout.
PostgreSQL also measures the result's serialized size against a 4 MB budget
before sending row values to the application, and withholds every row past it:
the result is truncated at the last whole row that fits, with the same
`truncated` flag. Only a first row that alone exceeds 4 MB is refused, with an
analytics error. The row cap alone cannot bound aggregate output.
CSV exports these same rows; narrow the query for a complete result. Chart specs
are JSON-schema validated and size-capped, refer only to their query rows,
load no external data and accept no expressions or authored palette overrides.
Saved charts on Reports and Home are rendered by the server and displayed as
inert SVG images. The browser never executes a saved Vega spec, including one
created before the current validation rules. Theme and palette changes request
a fresh image; exact values remain in the report's table rather than hover
labels. The document queues at most two saved-chart render requests at once,
so six Home pins can load without competing for all rendering slots. Trusted
built-in charts such as Presence still use the Vega interpreter under the CSP.
Server SVG/PNG rendering runs Vega in a disposable worker with a ten-second
deadline, a 128MB old-generation heap limit and at most two concurrent renders
per process. Input and SVG output are each capped at 4MB. Expanding transforms
that exceed these budgets fail as an analytics error; narrow or aggregate the
query before retrying. A busy renderer (both of the instance's two render slots in use) answers
`429 RATE_LIMITED` with `Retry-After` over REST, `CONFLICT` (exit 6) at the
CLI and in MCP; the web retries it with backoff.

## Supported SQL vocabulary

The guard accepts a subset of SELECT SQL. It currently refuses `EXCEPT`,
`INTERSECT`, `= ANY(…)`, jsonb `->` / `->>` operators, and the
`substring(value from 'pattern')` form. Use joins or EXISTS for membership,
and `substring(value, start, length)` for positional extraction.
Unbounded value builders (`concat`, `||`, `array_agg`, `string_agg`, and
array subqueries) are refused before execution: they can exhaust PostgreSQL
memory before a result-size check. `ARRAY` accepts scalar literals only.
Row constructors are refused for the same reason; scalar `IN` and `NOT IN`
lists remain supported.
An `ORDER BY`, `LIMIT` or `OFFSET` after a `UNION` is refused, because the
parser cannot tell it from the same clause on the union's last arm; order or
limit the union from outside a subquery instead:
`select * from (select … union all select …) u order by 1`.
Mixing `UNION` and `UNION ALL` so that a union of one kind is the right-hand
arm of the other is refused for the same reason: the parser gives
`a union all (b union c)` and `a union all b union c` one tree, and they
return different rows. Group the left-hand part explicitly —
`(a union all b) union c` — or put the right-hand part in a subquery:
`a union all select * from (b union c) u`. A chain of one kind is accepted
however it is grouped, because the grouping cannot change its rows.
Whole-row value references (a bare relation name or alias used as a value)
are refused too; use distinct table aliases and select named columns. An
output alias named in `ORDER BY` or `GROUP BY` (`count(*) as activity … order
by activity`) is a column and is accepted. Shipped reports use the supported
aggregate vocabulary.

A qualified name `t.c` must name a column of a relation `t` in scope: a view,
a CTE or a subquery alias in this query's `FROM` or an enclosing one, so
correlated subqueries work, and a function in `FROM` (always LATERAL in
PostgreSQL) reads the items before it. PostgreSQL reads a `t.c` whose `c` is not a column
of `t` as the function `c` called on `t`'s whole row (`m.to_json` is
`to_json(m)`), which would bypass both the function list and the whole-row
rule, so the guard refuses that functional notation, and a `t` that names no
relation in scope, before execution. A qualified column such as `x.x` in
`(select 1 as x) x` is still a column and is accepted. The guard names a CTE's
or subquery's columns the way PostgreSQL does: an alias, else the column a bare
reference names, else the function called (`count`, `coalesce`), else a cast's
type (`int4` for `1::int`) or `case`; an unnamed expression (`1 + 1`) cannot be
referenced by a qualified name, so alias it. A schema-qualified column
(`analytics.members.member_id`) is accepted when that view is in `FROM`
without an alias, which is where PostgreSQL looks for it; with an alias
(`from analytics.members m`) PostgreSQL refuses it and so does the guard, so
use `m.member_id`. It must still name a column: `analytics.members.to_json`
is refused for the same reason `m.to_json` is.

The guard knows each view's columns from a static list,
`ANALYTICS_VIEW_COLUMNS` in `packages/engine/src/analytics-guard.ts`. A
migration that adds, drops, renames or reorders a column of an `analytics.*`
view must change that list in the same commit; `packages/engine/test/analytics.test.ts`
compares it with `select * … limit 0` from every view and fails until they agree.
`packages/engine/test/analytics-names.test.ts` does the same for the names the
guard derives, over a seeded grid of a few thousand projections built from the
allowed functions, casts and expressions, so an added function or type whose
name disagrees with PostgreSQL's fails there.

A `$` inside a SQL string literal is text, not a parameter: the binder
tokenises the query and preserves quoted strings exactly, so
`select 'a$b' as value` runs and returns `a$b`, and a literal `'a$1b'` stays
itself beside a real `$1`. Parameters are positional outside literals, with
`--param` keyed by number:

```sh
ocmgr analytics query 'select $1::text as value' --param '1=a$b' --json
```

Unknown syntax fails closed with a USAGE error; these limits apply equally to
CLI, REST, MCP and saved reports. Consult `analytics describe` for available
columns before writing a query.

## Refresh and operation

Rollups are private materialized views at identity grain, inaccessible to the
analyst, surfaced through tenant-filtered barrier views. Live joins apply
current merges, erasure and team status even before the next refresh. The
hourly `analytics.refresh` job runs at minute 17; `profiles rebuild` refreshes
synchronously. The narrowly granted sweeper refreshes the entire shared store
once, rather than replacing it with one tenant's rows. It refreshes
CONCURRENTLY and on a statement timeout of its own, so a refresh neither blocks
nor fails the analytics queries of the workspaces waiting on it.

```sh
ocmgr jobs ls --queue analytics.refresh --json
ocmgr profiles rebuild --json
ocmgr analytics query 'select sum(count) as events from analytics.daily_activity' --json
ocmgr analytics query 'select count(*) as events from analytics.activity' --json
```

Two views read rollups and are nonetheless current. `contribution_days` has
one row per account and UTC day with `contributions` and the day's first and
last contribution (`first_at`, `last_at`); `thread_firsts` has one row per
account and thread with that account's first event of any type. Each write to
activity — an insert, or an update such as a thread reference repaired on
replay — marks the account's day and the thread it touched as changed when it
commits. The view reads the rollup for every day and thread that has not
changed since the last refresh and recounts the rest from activity, so a
backfill of old history counts at once, a repair shows at once, nothing counts
twice, and each row stays one account's day or thread. The hourly refresh folds
only what changed. A row has a contribution inside
`[lo, hi)` exactly when `last_at >= lo and first_at < hi`, provided `lo` and `hi`
fall on different UTC days; inside one UTC day, read `analytics.activity`. A
thread's first non-team event is the least `first_at` of its non-team rows.

```sh
ocmgr analytics query 'select sum(contributions) as contributions from analytics.contribution_days' --json
ocmgr analytics query 'select count(*) as contributions from analytics.activity where is_contribution' --json
```

The two contribution totals always agree.

Check the two event totals agree after rebuild with no intervening ingestion. A stale
rollup with no worker is repaired by rebuild; a cost rejection needs a narrower
window or a rollup, not more privileges.

The monthly rollup is built from the daily one, and every refresh reads daily
first. Migration 0129 made that change. If the daily rollup exists but holds
no data (it was refreshed `WITH NO DATA`, or restored without its data), the
migration runner populates it before applying 0129, in the same transaction.
The monthly rollup 0129 builds then reflects the activity that exists. Without
that step, the upgrade stopped at 0129 with "has not been populated".

## Live fixture evidence

The screenshots in [assets/analytics](assets/analytics/reports-light.png) come
from `ocmgr spike --name "Analytics fixture" --fixture 600 --seed 7 --noise medium`
followed by actual `ocmgr serve --port 3995`, a local sign-in and saved reports.
The matcher produced 747 canonical members from that noisy 600-person fixture;
analytics measures the resulting graph. Ground-truth metric tests separately
seed the generator's known human links to test definitions without matcher
errors. The generator and matcher baseline are unchanged.

- [Reports, light](assets/analytics/reports-light.png)
- [Reports, dark](assets/analytics/reports-dark.png)
- [Home pins](assets/analytics/home-pins.png)
- [800×450 PNG, light](assets/analytics/report-light.png)
- [800×450 PNG, dark](assets/analytics/report-dark.png)

## Default reports and existing workspaces

New workspaces receive six editable reports in the workspace-creation transaction.
Three are pinned to Home: `active-weekly` (distinct contributors per UTC week,
12 weeks), `new-vs-returning` (active people split by first-seen month, six
calendar months), and `source-mix` (overlapping active people per source, 90 days).
The other three are `contributor-funnel` (one event, two events, three active
UTC weeks over 90 days), `responsiveness` (weekly median hours to first team
reply with known/answered coverage over 12 weeks), and `retention-cohorts`
(cohorts starting within six activity months, including inactive people).
All exclude team and classified bots, and every count of active people counts contributions
(`is_contribution`) only; retention leaves future cells blank. A workspace's
reports keep the SQL they were created with: a default report seeded before
`is_contribution` existed still counts any activity until somebody edits it to
add `and is_contribution` (restore only upgrades recognized shipped SQL versions). Boundaries are UTC,
start-inclusive and end-exclusive. Null `$1`/`$2` defaults roll forward at run
time; override them with `--param 1=2026-06-01 2=2026-09-01`.

Existing workspaces are unchanged by migration. The operator (including the
hosted instance owner) adds the set once:

```sh
ocmgr reports restore-defaults --dry-run --json
ocmgr reports restore-defaults --json
ocmgr reports list --json
```

Check `added`, `updated`, `unpinned`, `kept` and `removed` keys. A stable `default_key` survives renames;
restore adds keys with no row, upgrades recognized unedited SQL, keeps edits, and never resurrects a removed
default. Names, pins, parameters, charts and ordering timestamps survive upgrades. Descriptions
change only when they still match the old shipped text. Repeated calls add nothing. Dry runs write nothing. When a missing
default would be a seventh Home pin, restore still adds it, unpinned, and lists
its key in `unpinned` (a subset of `added`); pin it once there is room. It never
changes somebody else's pins to make room.
The same write-scoped operation is `restore_default_reports` in MCP and
`POST /v1/reports/restore-defaults` with `{ "dry_run": true }` in REST.
Reports offers Restore defaults in its toolbar and empty state.

Five of the six read the rollups above: `active-weekly`, `new-vs-returning`,
`source-mix` and `retention-cohorts` count people from `contribution_days`, and
`responsiveness` finds thread starts in `thread_firsts` and team replies in the
window's activity. Home and `get_metric` share the same metric compiler.
The integration tests compare its rows with the live activity definitions
before refresh, after refresh and after late arrivals. `contributor-funnel`
still reads `analytics.activity`, since
an event count at a mid-day bound is not in a daily row. The default report a
workspace was seeded with, while its SQL is still exactly that default's
shipped text, is allowed a higher estimated cost than `run_query`, because
joining every member to resolve team, bots and erasure live is estimated by
community size; the five-second limit still applies. An edited default, and a
report you create yourself, gets the ordinary ceiling even when its SQL is a
copy of a shipped text. Workspaces created
earlier keep their stored SQL until `restore-defaults` above moves untouched
copies to these definitions; an edited report is left alone.

Hand-off 24 validation used `spike --fixture 20000 --seed 7 --noise medium`,
then ran all six definitions after matching and profile rebuild. In definition
order the runs returned 10, 10, 3, 3, 10 and 20 rows in 366, 373, 222, 219,
625 and 309 ms, with the declared columns and `truncated: false` throughout.
These are local evidence, not latency guarantees. The integration test also
loads the unchanged 20k generator with known human links and team labels,
checks every chart and query through the guard, and keeps the five-second limit.

## Community events

`analytics.events` exposes `event_id`, `connection_id`, `source`, `title`,
`starts_at`, `ends_at`, `venue`, `platform`, `status`, `thread_id` and
`connector`. `source` is the connection's source kind, which is `generic` for
every piece; `connector` names the piece (`piece:zoom`, `piece:calendly`), so
group by it to count Zoom and Calendly events apart. `analytics.connections`
carries the same `connector` column.
For community-event scorecards, `analytics.activity.is_event_registration` selects
`event_registered` rows and Circle `event_rsvp` rows explicitly reporting `yes`.
For a standalone count of Gradual registrations, filter `analytics.activity` on
`type = 'gradual.event_registered'`. Gradual supplies participation activity only.
Unknown, `no` and `maybe` Circle RSVPs do not count. The flag describes one row,
and a Circle RSVP change is a new row, so a member who answered `yes` and then
`no` still has a flagged row.

`analytics.event_rsvps` says who is still registered, one row per member per
Circle event: `thread_id`, `connection_id`, `member_id`, `is_team`,
`is_registered` and `observed_at`. Count a flagged `event_rsvp` only where
`is_registered` is true, as the scorecards do. Each account's latest answer
decides, in the order OCMGR observed it rather than by `rsvp_date`, because
that date may not change with the answer. Within one page, the latest
`rsvp_date` wins, with `yes` winning a tie. The complete roster uses the same
answer. A row with no status says nothing either way. A member with several accounts stays
registered while any account's latest answer is `yes`.

A complete read of an event's roster, before the event starts, also records
a withdrawal for anybody with a `yes` it no longer lists, and a later complete read
that lists them again reverses it. `observed_at` is when OCMGR read the roster: the
source gives no time for the change, and no activity row is created. A partial or
failed read, a roster larger than 5,000 accounts, a read that lists an account it
cannot resolve, or one read after the event started changes nothing. Nor does a
roster over several pages unless Circle's `count` matches the rows read. A withdrawal in
the last day before an event can therefore be missed, because Circle reconciles
daily. That Circle removes a withdrawn RSVP from `event_attendees`, and what it
does to `rsvp_date`, and whether this endpoint sends `count`, has not been observed
live.

Join it to `analytics.activity` on `thread_id` to count registrations and
attendance by the event's start time. Event metadata is non-personal current
state: a rename or reschedule updates it; member erasure retains the event
and excludes the person's activity from analytics immediately.

`venue` is `in_person`, `online` or `unknown`, and `platform` is the source's
own word. For Luma, `offline` is `in_person`, each documented online platform
is `online`, `missing` (no location set) and a `location_type` Luma has not
documented are `unknown` — and Luma's own `unknown` is `online`, which it defines as an online event whose meeting link it does not
recognise (Teams, Webex, a custom URL), so `platform = 'unknown'` with
`venue = 'online'` is expected. Rows stored before this mapping (venue
`unknown` for that platform) correct themselves: every poll upserts the events
it lists, venue included, so the next poll rewrites them. Events older than the
connection's listing window (`since`, two years by default) are no longer
listed and keep their stored venue.


## Presence

`analytics.presence` exposes `day`, `member_id`, `connection_id`, `source`,
`basis` and `is_team`: one row per observed member, community connection, UTC
day and evidence basis (`event`, `last_seen` or `daily_active`; ADR 0030). It
carries no visit time and no account id. Erased presence and erased members are
left out. A day with no row is unknown, not a day nobody visited. For Slack it is
filled by the member analytics import (`docs/presence.md`), where a weekly
export records one `last_seen` per active member on their last-active day: the
set of people who visited in the week is exact, the days they visited are not.
`count(distinct member_id)` over a closed week is the visited count the weekly
scorecard reports.

## Threads

`analytics.threads` exposes `thread_id`, `connection_id`, `source`, `origin`,
`title`, `posted_at`, `answered` and `is_team`: one row per thread described by a
source or observed in activity. Source metadata takes precedence. For
activity-derived threads, `posted_at` is the earliest observed event; `origin`
and `answered` are null. `thread_id` is the same expression as
`analytics.activity`'s, so
`activity.thread_id = threads.thread_id` joins a thread to its messages.
`origin` is where the root was written (`slack` or `site`), `answered` says an
answer was chosen, and `is_team` is the root author's, false when the author is
unknown to the connection. A thread whose root author was erased is left out,
as their activity is.

## Event and closed-week scorecards

The skill includes [event-scorecard.sql](../deploy/claude-plugin/skills/community-metrics/sql/event-scorecard.sql)
(start/end UTC parameters) and [weekly-scorecard.sql](../deploy/claude-plugin/skills/community-metrics/sql/weekly-scorecard.sql)
(Monday date/segment name). The latter refuses open weeks and non-Mondays by
returning no rows. Verify the segment name with `ocmgr segments list --json`.
Read the members line as membership immediately before the next Monday:
`entered_at < end` and `left_at >= end` (or no departure). Later movement does
not change it. Current canonical identities, erasure and team classification
still apply, so this is historical membership rather than a frozen export.

Event rows count scheduled events whose starts fall in the selected period,
grouped by UTC week and venue. People are distinct per week/venue, including
across events, and attendance rate is attendees / registrants (null without
registrants). Registration time does not select the event cohort. A virtual
join-link click is an attendance proxy. Content counts threads posted in the
week from `analytics.threads`, by `origin` (`site` and `slack`), staff's left
out: exact for every thread a source describes, which today means the
Tightknit feeds of the Slack connection. A connection no thread fact describes
(a Slack workspace without Tightknit, GitHub, Discourse) is still counted by
first-known thread roots, by `source`, the approximation used before thread
facts; a connection with any thread fact is counted from its facts only, so a
Slack channel with no Tightknit feed on that connection is not in this line.
`posted` counts people with a recorded
contribution in the week (`is_contribution`: any activity but the
channel-membership and account events `presence list` also leaves out, so a
channel join a Slack poll records is not posting) — `visited` people with any `analytics.presence` day in
it, `visited_without_posting` the readers, and `active_members` posted or
visited. A week with no presence import behind it reports `visited` as zero,
which means unknown. These recipes add no default report to Home.

## Tested metrics for charts

`get_metric` (`ocmgr analytics metric <name>`, `POST /v1/analytics/metric`)
returns tidy rows, columns with PostgreSQL type, unit and label, a definition,
coverage notes, SQL and bound params. It uses the same read scope, tenant-bound
analyst, SQL guard, five-second timeout, 10,000-row cap and 4 MB result limit
as `run_query`. Its compiled queries have an estimated cost ceiling of 10,000,000.
Dates are UTC, start inclusive and end exclusive;
explicit `{start,end}` is required, with a ten-year maximum. Partial buckets
are labelled with their UTC start. Time-grain counts include every day, Monday
week or month in the window with zero for quiet buckets; medians without answers
remain null. New/returning and entered/left include both categories. Source and
segment groups come from eligible rows in the window; no groups are invented
when none occur. Zeros describe recorded data, not a guarantee of source coverage.
`generate_series` supplies this calendar under the same analyst budgets.

Names: `active_members`, `new_members` (new vs returning active people),
`activity_by_source`, `retention`, `reactivation`, `responsiveness`,
`contributor_funnel`, `organisation_coverage`, `source_mix`,
`segment_movement`, `event_scorecard`. The input schema documents the closed
options. Time series accept `day|week|month`; retention accepts only month,
events only week, and reactivation, funnel and organisation coverage take no
grain. Source metrics always group by source, coverage by organisation,
movement by segment and events by venue; other metrics accept no group_by.
Unsupported choices return USAGE naming supported options. Without grain,
time series aggregate the period, except retention (month), movement (week)
and events (week). Reactivation's preceding gap has equal duration in UTC days.
Retention's `cohort_range` is `window` by default: cohorts whose first-seen UTC
month starts in the selected calendar-month window, including a partial first
month. `all` includes older cohorts. Cohort membership always spans the whole
calendar month, even at partial start/end boundaries; contributions remain within
the requested dates. This option is rejected for other metrics. CLI parity is
`--cohort-range window|all`.

```sh
ocmgr analytics metric retention --start 2026-08-15 --end 2026-11-01 --cohort-range all --json > retention.json
jq -e '.name == "retention" and .truncated == false and (.notes | any(contains("All historical cohorts")))' retention.json
```

Staff and classified non-person bots are excluded by default. `team:true`
includes both; an analyst transaction-local flag permits classified bots
through the existing masked members view for that request alone. Ordinary
queries/reports keep excluding bots; ad-hoc `run_query` can explicitly set
`include_non_persons:true` (`analytics query --include-non-persons`). Team
replies in responsiveness always mean actual staff, even with `team:true`.

```sh
ocmgr analytics metric active_members --start 2026-08-01 --end 2026-09-01 --grain week --json > metric.json
jq -e '.truncated == false and .team == false and (.columns | any(.unit == "people"))' metric.json
```

`packages/engine/src/metrics/` owns the recipes and tool SQL selection.
`pnpm exec tsx scripts/generate-metric-recipes.ts` writes the plugin's SQL
copies; `test/metric-recipes.test.ts` rejects drift. Edit the engine source,
not plugin SQL. The dashboard skill uses get_metric directly and carries a
generated copy of `@ocmgr/chart-theme` configuration, checked for drift too.

`run_report` accepts `format:"vega"` (`reports run <id> --format vega --json`),
returning `spec` and capped `rows` side by side, plus `config`, the app's
Vega-Lite chart config for the requested `theme` and `palette`. Spec data is
named `rows`; a table report returns null spec and no config. Specs are validated again on read. This
mode does not render, inline extra rows or fetch external data. Explore may
call only json and vega report formats; CSV/SVG/PNG remain direct tools.
An arbitrary saved spec can multiply data through composed transforms: use
bounded SVG/PNG server rendering for it, or build a simple trusted artifact
chart over aggregate rows. Never execute untrusted saved transforms in a browser.

### Charts look like the app's

Every chart surface draws from `@ocmgr/chart-theme`: the Vega charts on the
Reports and Usage screens, the SVG and PNG `run_report` renders (and Home's
pinned previews), and the `chart_style` object `get_metric` and
`describe_analytics` return for a client that draws its own chart. Its
`src/tokens.ts` holds the app's colours, font stacks, radii and type sizes, and
`apps/web/test/chart-tokens.test.ts` fails when they differ from
`apps/web/src/theme.css`, so a change to the app's palette has to reach the
charts in the same commit. The accent is `#FF2D8A` on both grounds, as on
screen; an exported image is framed as one of the app's panels (ground, 1px
rule border, 8px radius, 15px semibold title).

An SVG names the app's font stack, so a browser or client opening it uses the
reader's own system UI face, as the app does. A PNG is drawn on the server,
where none of those faces exist, so the rasteriser is handed Inter (installed
in the runtime image as `fonts-inter`), then DejaVu Sans; numbers use
JetBrains Mono. `chart_style.fonts` gives a client the same stacks, ending in
generic `sans-serif` and `monospace`, so a client without the platform faces
still draws legible text.

```sh
ocmgr analytics metric active_members --start 2026-08-01 --end 2026-09-01 --grain week --json > metric.json
jq -e '.chart_style.light.accent == "#FF2D8A" and .chart_style.dark.accent == "#FF2D8A" and (.chart_style.rules | length > 0)' metric.json
```

`workflow_chart` guides describe → saved report or get_metric → chart, with
run_query for other aggregates. Compact initialization names this path, and
get_metric and run_report are listed as essential reads so a client that only
calls listed tools can reach them. To show a chart, the agent calls run_report
on a saved report. A client that supports MCP Apps (Claude, ChatGPT, VS Code)
shows Datum's own render under the call, in the client's light or dark theme,
from the `ui://datum/chart.html` view. Other clients receive a PNG in the same result. Explicit exports retain the requested format and theme. The agent draws a chart itself only for a dashboard artifact or
without write access to save a report. Never chart personal data even
when a report exposes it under the personal-data gate.

All six Home defaults reuse the shared metric compiler. Home's rolling windows,
weekly/monthly grains, response hours and cohort-age heatmap fields are presentation
parameters in `packages/engine/src/metrics/reports.ts`. Quiet active weeks contain
zero counts. Retention selects cohorts starting within the window, uses whole-month
denominators at partial boundaries, and allows ages beyond five for longer windows.
Future retention months are omitted. Responsiveness keeps its answered-only median
and known/answered coverage; quiet weeks contain zero counts and a null median.
Existing saved copies change only through the recognized-version restore rule;
see ADR 0032's “Home uses the shared metric definitions” amendment.
The weekly scorecard still uses the shared SQL recipe
through run_query because it also requires a segment name and a closed Monday;
get_metric includes the simpler event scorecard.
