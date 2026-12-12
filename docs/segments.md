# Segments

A segment is a saved filter, plus a list somebody added by hand, plus a
membership that remembers when each person arrived. ADR 0025 is the argument;
this page is how to use it.

A segment's `definition` is jsonb on the `segments` row and has two halves,
both accepted forever:

```json
{
  "filter": { "all": [ { "field": "contact.tags", "op": "any_of", "value": ["champion"] } ] },
  "company": "acme"
}
```

`filter` is the language below. The four flat keys beside it — `query`,
`source`, `company`, `activeSince`, `tags` — are what a segment could be saved
with before the language existed, and they are still what
`ocmgr segments create --filter-tag champion` writes. A definition carrying
both means **both**: they are `all`-ed together, because somebody who narrowed
a saved search meant to narrow it.

A definition with neither is not "matches everybody". It is "explicit
membership only", and every surface that evaluates one has to say so out loud:
`segmentPredicate` returns `null` rather than a predicate.

## The filter language

A filter is a tree. Every node is one of four things:

| Node | Means |
|---|---|
| `{"all": [ … ]}` | every branch holds |
| `{"any": [ … ]}` | at least one branch holds |
| `{"not": … }` | the branch does not hold |
| `{"field": …, "op": …, "value": …}` | a condition |

Nesting is limited to **four levels** counting the root, and a filter may hold
at most **fifty conditions**. Both are refused at the call that tried to save
one, with the path — `all[1].op` — in the message.

Every object is strict. A key nobody meant to add, an operator a field does not
take, a value of the wrong shape: each is an error naming where it is, rather
than a segment that quietly matches nobody. This is the same decision
`RoutingFilter` made, for the same reason.

The vocabulary is exported as data — `SEGMENT_FIELDS` in `@ocmgr/core`, and
`segmentFields(tx)` in `@ocmgr/engine` for the same list with the workspace's
own custom fields appended — so a filter builder or an agent can offer exactly
the fields that exist without reading any SQL. The REST route, the CLI command
and the MCP tool that hand it out are CF-fqcowlwk.

### Operators, by field type

| Type | Operators | Value |
|---|---|---|
| text | `is`, `is_not`, `contains`, `not_contains`, `starts_with` | a string |
| text | `is_empty`, `is_not_empty` | none |
| enum, list | `any_of`, `none_of` | an array of 1 to 200 strings |
| list | `is_empty` | none |
| number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte` | a number |
| number | `between` | `[from, to]` |
| date | `before`, `after` | an ISO-8601 instant |
| date | `within_last`, `not_within_last`, `within_next` | `{"days": 30}` |
| date | `is_empty`, `is_not_empty` | none |
| boolean | `is` | `true` or `false` |
| any custom field | `is_empty`, `is_not_empty` | none |

Four things about what these mean are worth knowing before you write one.

**A negation is an exclusion.** `organisation.name is_not "Acme"` selects
members who are in no organisation called Acme — *including* members in no
organisation at all. It does not select members who happen to have a second
employer. Negative operators other than date windows compile to `not exists (… the positive
form …)`, and every leaf is made two-valued, so a member with nothing in the
column is kept by `not` rather than dropped by SQL's third truth value.

**`before` is `<` and `after` is `>=`**, so the two partition the timeline at
the instant given and nobody can be in neither.

**`is_empty` is about presence, on every type including boolean.** On a custom
field it means "nobody has written a value here", which on a boolean one is a
different fact from `is false` — somebody wrote `false` and somebody wrote
nothing are both falsy and only one of them is empty. `is_not_empty` is its
negation, not a synonym for `is true`.

**`within_last` is evaluated against `now()` in the database**, never against a
timestamp baked in when the filter was saved. That is what lets a materialised
membership go stale and be re-evaluated: "seen in the last 30 days" means the
last 30 days today, not the 30 days before the afternoon somebody wrote it.

A filter also has three sizes, and all three are refused at the call that saves
one rather than at the statement that runs it: at most four levels of nesting,
at most fifty conditions over the whole tree, and at most 200 values in one
`any_of` or `none_of`. The last is arithmetic rather than taste — every value is
a bind parameter and a compiled filter is a single statement, so an unbounded
list walks off Postgres's 65,535-parameter ceiling and comes back as a protocol
error rather than as the caller's mistake.

### Fields

### contact

| Field | Type | Operators | What it means |
|---|---|---|---|
| `contact.search` | text | `contains` | Search name and handle by substring and company by whole words; email matches only a whole address after trimming, ignoring case. Use contact.email_domain for domains. Pseudonymous agents cannot use contact.search, contact.name or contact.handle conditions. |
| `contact.name` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The golden record’s name. |
| `contact.handle` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The golden record’s handle. |
| `contact.title` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | Job title, as a source reported it. Nothing infers one. |
| `contact.company` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The company on the golden record — what somebody typed into a profile, not the derived organisation. `organisation.*` is the derived one. |
| `contact.bio` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The profile bio a source published. |
| `contact.location_city` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | City, as a source reported it. |
| `contact.location_country` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | Country, as a source reported it. |
| `contact.email_domain` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The domain of any **verified** address on any of the member’s accounts. Verified, because anybody can type a domain into a bio. |
| `contact.has_notes` | boolean | `is` | Whether this member has an unredacted note. New notes re-evaluate affected segments. |
| `contact.has_email` | boolean | `is` | Whether any account carries an address at all, verified or not. On a Slack-export-only workspace this is false for everybody: an export carries no addresses. |
| `contact.has_organisation` | boolean | `is` | Whether the member belongs to a derived organisation. |
| `contact.is_team` | boolean | `is` | The workspace’s own staff: a verified address on a `team_domains` domain, or the reserved `team` tag. Every headline count means the community with these left out. |
| `contact.sources` | enum | `any_of`, `none_of` | The sources the member has an account on. One of `self`, `github`, `slack`, `discourse`, `generic`, `csv`, `enrichment`. |
| `contact.identity_count` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between` | How many source accounts are linked into this one person. |
| `contact.first_seen` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | The earliest `first_seen` across the member’s accounts. |
| `contact.last_visited` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | Latest observed community visit day; missing presence is unknown. See [presence](presence.md). |
| `contact.visited_days_30d` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between` | Distinct observed UTC visit days including today and the previous 29 days. |
| `contact.last_seen` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | Latest `last_seen` across accounts from profile observation and activity timestamps (including reactions/joins); excludes presence. Use contact.last_visited for visits. |
| `contact.tags` | list | `any_of`, `none_of`, `is_empty` | The community’s own labels, by name or id. A filter, never a signal: tags do not reach the matcher (ADR 0023). |
| `contact.segments` | list | `any_of`, `none_of` | Membership of another segment, by name or id: its explicit list unioned with its own filter. A segment may not reach itself, however long the chain. |
| `contact.custom.<field>` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | A workspace custom field, named inline by its name or its key. Its type — and so the operators it takes — is the field’s own `value_type`; `segmentFields(tx)` lists the workspace’s fields with theirs. |

### activity

| Field | Type | Operators | What it means |
|---|---|---|---|
| `activity.count` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between` | How many events the member has, narrowed by a **required** `where`. "One or more pull requests in the last 30 days" is this field. |
| `activity.first_at` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | When the member’s earliest matching event happened. `where` is optional. |
| `activity.last_at` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | When the member’s latest matching event happened. `where` is optional. |
| `activity.title` | text | `contains`, `not_contains` | A substring of the **title** a source published for the thing — a pull request’s, an issue’s, a topic’s. Never message text: the words are not stored (ADR 0007), so there is nothing to search. |

### organisation

| Field | Type | Operators | What it means |
|---|---|---|---|
| `organisation.name` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The member belongs to an organisation with this name. |
| `organisation.domain` | text | `is`, `is_not`, `contains`, `not_contains`, `starts_with`, `is_empty`, `is_not_empty` | The corporate email domain the organisation was derived from. |
| `organisation.key` | list | `any_of`, `none_of` | One organisation, by its key (`domain:acme.io`, `github:acme`) or its id — the organisation the Members table’s organisation filter and the organisation page name. Unlike `organisation.name`, it cannot confuse a GitHub org with a domain whose derived name reads the same. |
| `organisation.kind` | enum | `any_of`, `none_of` | Which of the two derivations found it: an email domain, or a GitHub org. One of `email_domain`, `github_org`. |
| `organisation.member_count` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between` | How many of *your community’s* people are in it — not a headcount. That is `organisation.employees`. |
| `organisation.tags` | list | `any_of`, `none_of` | Tags on the organisation, by name or id — the same `tags` rows people carry. |
| `organisation.first_seen` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | When anybody from the organisation first appeared. |
| `organisation.last_seen` | date | `before`, `after`, `within_last`, `not_within_last`, `within_next`, `is_empty`, `is_not_empty` | When anybody from the organisation was last seen. |
| `organisation.employees` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between`, `is_empty`, `is_not_empty` | A headcount, which nothing in OCMGR fills in — it comes from a BYO enrichment provider or it does not exist. `is_empty` is the honest filter here, and on most workspaces it selects every organisation. |
### `activity.*` and its `where`

An `activity.*` condition counts events, and the `where` beside it says which
ones. `activity.count` **requires** one — counting every event a member ever
produced is what an empty `where` would mean, and nobody means it — and
`activity.first_at`, `activity.last_at` and `activity.title` take one
optionally.

| Key | Means |
|---|---|
| `source` | one of the source kinds |
| `types` | the connector's own type words: `message`, `pr` (a GitHub pull request), `topic_created`. Matched without regard to case, as `channel` is: `Topic_Created` and `topic_created` are one type |
| `channel` | where it happened: a Slack channel, a Discourse category, a repository. `#support` and `support` are one channel |
| `within_last_days` | a trailing window, against `now()` |
| `is_contribution` | `true` excludes membership and account lifecycle events; reactions count, matching Home. `false` selects only those excluded events. Use `activity.first_at` with this flag and `after`/`before` bounds for a closed first-contribution cohort. |
| `needs_reply` | a question from a place, older than the workspace's reply window, that is the root of its conversation and has no later reply contribution. Passive events (reactions, votes, joins, account changes) and Discord's opening records do not count as replies |

```json
{
  "all": [
    { "field": "contact.is_team", "op": "is", "value": false },
    {
      "field": "activity.count",
      "op": "gte",
      "value": 1,
      "where": { "source": "github", "types": ["pr"], "within_last_days": 30 }
    }
  ]
}
```

Both `types` and `channel` are compared with case folded on both sides. They
are closed vocabularies the connectors write — every shipped one emits its
types in lower case — and two clauses of one `where` disagreeing about case is
a filter somebody finds by writing it, saving it, and watching it match nobody
(CF-ypamsrqw).

`needs_reply` is the Activity feed's marker as a filter, with one half
deliberately missing: the feed excludes the team, and here the member *is* the
actor, so `contact.is_team` is the condition that says so.

### Two fields that are not what they look like

**`activity.title` searches titles and nothing else.** Message text is not
stored (ADR 0007) — ingest keeps the identity references and the metadata and
discards the words — so there is nothing else here to search. A source that
publishes a title for a thread (a pull request's, an issue's, a forum topic's)
puts it in `payload.title`, and that one named key is what this reads. There is
no keyword search over what people said, and there is not going to be one.

**`organisation.employees` is almost always empty.** Nothing in OCMGR fills it
in: a headcount comes from a BYO enrichment provider or it does not exist, and
a guessed one reads exactly like a known one. `is_empty` is the honest filter,
and on most workspaces it selects every organisation.

More generally, the vocabulary above is the whole of it. The enrichment class a
competitor's filter panel is half made of — revenue, capital raised, funding
stage, tech stack, industry, sentiment, impact points — is not in it, because
none of it is a thing this graph holds. A field that compiled to a column
nobody fills is a filter that silently matches nobody, which is worse than a
field that is honestly absent.

### Segments naming segments

`contact.segments` is membership of *another* segment: its explicit list
unioned with its own filter, which is the same union `segments status` reports.

```json
{ "field": "contact.segments", "op": "none_of", "value": ["Champions"] }
```

A segment may not reach itself, however long the chain. A filter that would
make one do so is refused when it is saved and again when it is compiled — the
second because two segments can each be saved on their own and be a cycle only
together — and a filter may pull in at most ten other segments transitively.

A *cycle* is the same segment twice on one chain, not the same segment twice in
one walk. "In Mid One but not in Mid Two", where both of those are defined over
the same leaf, is a diamond and is perfectly ordinary; it is allowed.

### How it is evaluated

One compiler, `segmentPredicate(tx, definition)` in
`packages/engine/src/segment-filter.ts`, produces one SQL predicate over
`members m left join member_profiles p`. Everything that evaluates a segment
goes through it: `segments status`, the membership materialiser, the
`/api/v2` counts and the contact page. They disagreed once, and a segment whose
count and contents describe different people is the failure this arrangement
exists to prevent.

Two properties of the compilation are worth stating because they constrain what
can be added to the language:

- **EXISTS subqueries only, never a join.** A filter that joined `identities`
  would return a member once per account and make `count(*)` lie. Anything that
  has to look at another table does so inside `exists (…)` or a scalar
  subquery, so the outer query stays one row per member however many conditions
  are stacked on it.
- **Everything a caller typed is a bind parameter, and every `LIKE` is
  escaped.** A company called `a_b` is one company, not a pattern that also
  matches `axb`; a `contains` of `%` selects nobody rather than everybody.

## Membership

Who is in a segment, when they arrived and who left overnight — the
materialised half (CF-ujbvgysj, ADR 0025). `segment_memberships` holds one open
row per (segment, member), whatever put it there; leaving is `left_at` and
nothing is ever deleted.

These rules answer most membership questions:

- **The membership is walked in the transaction that saves the definition.** A
  segment created over an existing community is not empty until the hour turns.
  On a community too large to walk inline, `evaluatedAt` comes back absent,
  which is how you tell "not walked yet" from "nobody matches".
- **An explicit add outranks the filter.** A filter that stops matching somebody
  a person put there leaves them alone; only rows of kind `filter` close.
- **Clearing the filter empties the filter's half of the segment.** A definition
  with no filter selects nobody by filter, so those rows close and what is left
  is exactly the people somebody added by hand. The rows close in the request
  that cleared it, always; on a segment larger than the inline bound the
  `segment.member_left` events are written by `segment.refresh` shortly
  afterwards rather than by the request, so a subscriber sees a large clearing
  arrive late — up to the sweep's hour — and never twice.
  If a new filter is saved before those departures are announced, incremental
  hooks defer that segment to `segment.refresh`; they still evaluate other
  segments normally. The refresh records the owed departures before recording
  re-entries. Until it runs, the segment retains its clearing mark and a null
  `evaluated_at`, and its filter memberships stay closed. Run
  `ocmgr segments refresh <segment> --json` to settle it without waiting for the
  sweep; `ocmgr segments status <segment> --json` shows the resulting membership.
- **Team domains and reply-time settings invalidate membership across the workspace.**
  Changing either clears `evaluatedAt` on segments with filters or automatic statuses,
  because `contact.is_team` and `where.needs_reply` read those settings. Existing
  memberships remain until the hourly sweep refreshes them; run
  `ocmgr segments refresh <segment> --json` to apply the new setting immediately.
  Saving the same normalized domains or reply-time limit does not request another refresh.
- **A clock covers the rest.** `segment.sweep` runs hourly at minute 7 and re-walks any
  filter segment not evaluated since that scheduled tick, which is the only thing that
  notices "seen in the last 30 days" stopping matching somebody at midnight
  with no row changing anywhere. An evaluation between sweeps does not skip
  the next tick: allow about 60 minutes plus worker backlog. On a self-host stack
  it reads the workspace `OCMGR_WORKSPACE` names; on an instance with more than one, it reads the
  workspaces that have a stale segment through a role that can read scheduling
  metadata but not definitions. Hosted workspace pages prioritize pending
  clearing announcements, then the oldest outstanding evaluation, with UUIDs
  breaking ties. Refreshed workspaces move behind older work on the next sweep,
  even though the new scheduled tick makes them due again. Each sweep enqueues at
  most 200 segments; a backlog can therefore take multiple sweeps to drain.
  Filterless rows are settled as pages are visited so they cannot hold a
  workspace's priority indefinitely.

`segments history` is the feed of arrivals and departures. Its cursor is opaque:
pass back the `nextCursor` you were given, unchanged.

Each hook costs about 20-25 ms per live filter segment, and that is very nearly
flat in the number of members that changed — a page of one and a page of five
hundred cost the same. So a workspace with fifty saved filters adds roughly a
second to every ingest page. ADR 0025 has the measurements.

The existing graph fence also covers segment-affecting writes such as label
updates, profile rebuilds and ingestion. These writes serialize within each
workspace, so a long-running write can delay others there; the fence does not
serialize different workspaces. Its throughput impact has not been benchmarked.

## A segment as a set you can walk (ADR 0036)

A segment's people are a list you can page through, narrow, export and act
on, not only a count:

- **`segment` on the member list.** `ocmgr members search --segment <id or
  name>`, `GET /v1/members?segment=`, and `search_members` with `segment` read
  the materialised membership above — exactly the people `memberCount`
  counts, the hand-added ones included. `ocmgr export --segment` and
  `GET /v1/export?segment=` export the same people.
- **`filter` on the member list.** The same tree a segment saves, without
  saving it: `ocmgr members search --filter '<json>'`, `GET
  /v1/members?filter=` (JSON, or base64url JSON — the Members screen puts the
  latter in its URL), `search_members` with `filter`. It goes through the one
  compiler, so it selects exactly what `segments preview` counts, and a bad
  tree is refused with the path of the problem.
- **The Members tab.** On a segment's page, the Members table scoped to the
  segment, with the team left out of the headline count by default and said
  so ("N of your own team not shown"). **Save as segment** on the Members
  screen opens the create form with the tree on screen filled in: the
  builder's tree, `all`-ed with a condition for each chip, so the segment
  selects the people the table was showing. The organisation chip becomes
  `organisation.key`, which names that one organisation.

### Statuses

A segment may carry a **status vocabulary**: at most eight statuses, each a
`key` (what a write names: lower case letters, digits, `-` and `_`), a
`label` (what a person reads) and a `tone` — one of `accent`, `healthy`,
`danger`, `muted`, the theme's own four, so a status chip's colour means what
the rest of the product means by it. **A new segment has none**; statuses are
opt-in per segment, and a segment without a vocabulary takes any short text as
it always did.

```sh
ocmgr segments update <segment> --statuses '[{"key":"contacted","label":"Contacted","tone":"accent"},{"key":"done","label":"Done","tone":"healthy"}]' --json
ocmgr segments set-status <segment> <memberId> contacted --also <memberId> <memberId> --json
ocmgr members search --segment <segment> --segment-status contacted --include status --json
```

- A status outside the vocabulary is refused (`USAGE`, exit 2), naming the
  keys it takes.
- **Several at once**: `--also` on the CLI, `memberIds` in the body of `POST
  /v1/segments/{segment}/members/status` (the same tool,
  `set_segment_member_status`, at a second address), at most 500 per call,
  one audit row per member whose status changed.
- **A member who is in by the filter keeps a status without being pinned
  in.** It is stored on their membership row (`segment_memberships.status`)
  and survives every re-evaluation while they still match; when the filter
  stops matching them, the status leaves with the row. Somebody outside the
  segment is added to its explicit list with the status, as before; clearing a
  status for somebody outside it changes nothing and adds nobody.

## Using segments

Every capability below is a CLI command, a REST route and an MCP tool, which is
the parity rule (AGENTS.md ground rule 1). `docs/api.md` is the table; this is
the order to do them in.

### At a terminal

```sh
export OCMGR_WORKSPACE=<workspace id>

# 1. What can a filter ask? A closed vocabulary, plus this workspace's own
#    custom fields with their real types.
ocmgr segments fields --json | jq -r '.fields[] | "\(.id)\t\(.type)\t\(.operators | join(","))"'
ocmgr segments fields --group activity --json

# 2. Try it before you save it. The count is the count the segment will report.
ocmgr segments preview --json --filter '{
  "all": [
    {"field": "contact.is_team", "op": "is", "value": false},
    {"field": "activity.count", "op": "gte", "value": 1,
     "where": {"source": "github", "types": ["pr"], "within_last_days": 30}}
  ]
}'

# 3. Save it. The membership is walked in the same transaction, so the segment
#    is not empty for an hour afterwards.
ocmgr segments create "Active contributors" --json --filter '{
  "all": [
    {"field": "contact.is_team", "op": "is", "value": false},
    {"field": "activity.count", "op": "gte", "value": 1,
     "where": {"source": "github", "types": ["pr"], "within_last_days": 30}}
  ]
}'

# 4. Who is in it now, and how many moved this week.
ocmgr segments status "Active contributors" --json

# 5. Who moved, and when. This is the half a saved search cannot answer.
ocmgr segments history "Active contributors" --limit 20 --json

# 6. Change the filter. The definition is replaced whole, never merged, and a
#    definition that actually changed re-walks the membership.
ocmgr segments update "Active contributors" --json --filter '{
  "field": "activity.count", "op": "gte", "value": 3,
  "where": {"source": "github", "types": ["pr"], "within_last_days": 90}
}'

# 7. Only if you need to: after a bulk import, or when `status` came back with
#    `refresh.inProgress: true`. This explicit command completes every page,
#    including without a worker; status then has `evaluatedAt`.
ocmgr segments refresh "Active contributors" --json
```

A mistake in a filter is refused at the call that made it, with the path in the
message and exit code 2:

```sh
ocmgr segments preview --json --filter '{"field": "contact.compnay", "op": "contains", "value": "acme"}'
# {"error":{"code":"USAGE","message":"(root).field: contact.compnay is not a field …"}}
```

`--clear-filter` on `update` leaves a segment whose members are only the ones
somebody added by hand; `--dry-run` on `create`, `update` and `refresh` does the
real work in a transaction that is rolled back, so the counts are real and
nothing is written.

### From an agent

Five tools, in the same order, and the descriptions say why each one exists:

1. `list_segment_fields` — the vocabulary. Call it first. It is *closed*: an
   operator a field does not take is refused rather than matching nobody, so
   guessing costs a round trip and reading this costs one.
2. `preview_segment` — `{filter}` → `{count, sample}`. The call to make while
   you are building a filter. It compiles through the same compiler a saved
   segment does.
3. `create_segment` / `update_segment` — `{name, definition: {filter}}`. The
   definition is replaced whole.
4. `segment_status` — `{memberCount, filterCount, evaluatedAt?, refresh, enteredLast7d,
   leftLast7d}`. `refresh` contains `inProgress`, `queuedAt` and `pagesDone`.
   While pending, the count can be partial: incremental hooks and completed
   pages may already have added members. `evaluatedAt` is set only when the
   full walk finishes; it is also absent for a broken filter.
5. `segment_history` — the feed of arrivals and departures.

`refresh_segment` is the sixth and is rarely needed: every write in the pipeline
re-checks the segments it could have affected, and an hourly sweep catches the
filters that go stale on their own. Explicit refresh completes every page before
returning `status: "walked"`, over REST and MCP as well as at a terminal, without
requiring a worker. Large walks can take longer than a normal read.

Automatic refreshes commit one page of 2,000 member rows at a time. The cursor
is private; status, get and list expose only the committed page count and
`queuedAt`, the time the refresh entered the durable backlog for the sweep
(not a pg-boss acceptance receipt). It can be null on older pending segments.
A stopped worker leaves this progress visible; restarting it or running an
explicit refresh completes the work. Changing the filter resets the cursor.
The web polls pending refreshes, showing “Refresh pending” before the first
page, “Refreshing…” between pages, and “Evaluated …” after completion.
Preview and materialised headline counts default to excluding team and erased members.
For an explicit everyone view, pass `team: true` to `preview_segment` or
`POST /v1/segments/preview`, or `--team` to `ocmgr segments preview`.
Members’ **Save as segment** carries its team toggle into that preview and
saves the full filter membership; saved headline counts still exclude staff.
Explicit additions can still make a saved segment larger than its filter preview.

### Over HTTP

```sh
KEY=ocmgr_live_…            # ocmgr apikey create --scopes read,write --name "filters"
BASE=http://localhost:3000

curl -s -H "Authorization: Bearer $KEY" "$BASE/v1/segments/fields" | jq '.fields | length'

curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -X POST "$BASE/v1/segments/preview" \
  -d '{"filter":{"field":"contact.has_email","op":"is","value":true}}' | jq '.count'

curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -X POST "$BASE/v1/segments" \
  -d '{"name":"Reachable","definition":{"filter":{"field":"contact.has_email","op":"is","value":true}}}'

SEG=$(curl -s -H "Authorization: Bearer $KEY" "$BASE/v1/segments?query=Reachable" | jq -r '.segments[0].id')
curl -s -H "Authorization: Bearer $KEY" "$BASE/v1/segments/$SEG"
curl -s -H "Authorization: Bearer $KEY" "$BASE/v1/segments/$SEG/history?limit=20"

curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -X PATCH "$BASE/v1/segments/$SEG" -d '{"description":"Anybody we could email"}'

curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -X POST "$BASE/v1/segments/$SEG/refresh" -d '{}'
```

`GET /v1/segments/fields` is above `GET /v1/segments/{id}` in the route table on
purpose: `fields` and `preview` are literal path segments, and a parameter route
matched first would send them to a lookup for a segment nobody named.

`POST /v1/segments/preview` is a POST that reads — a filter is a tree, and there
is no honest way to put one in a query string. It needs the `read` scope, like
every other read, and the billing gate agrees: it takes the route's scope off
the same table `/v1` mounts itself from rather than off the HTTP method, so on a
hosted workspace whose plan has lapsed a preview keeps answering while the
writes beside it are `402` (ADR 0018 — reads never stop).

## Pin segments to Home

`ocmgr segments update Champions --pin --json` pins an existing segment;
`--unpin` removes its card. REST is `PATCH /v1/segments/{id}` with
`{"pinned":true}` (or false); MCP is `update_segment` with `pinned`.
At most six segments can be pinned per workspace, independently of reports.
`ocmgr segments list --pinned --json`, `list_segments` with `pinned:true`, and
`GET /v1/segments?pinned=true` verify the saved pins. Home shows the community
count and seven-day entries/departures, excluding staff from all three.

## Add a CSV import

Accept the mapping in Import CSV. Under **Or import at a terminal**, choose a
segment and run the generated commands in order. The last two commands add the
imported members to the segment and check their status.

```sh
ocmgr segments add SEGMENT_ID --connection CSV_CONNECTION_ID --json
ocmgr segments status SEGMENT_ID --json
```

The final step uses `add_to_segment` with `connection_id`, or
`POST /v1/segments/{id}/members` with `{"connection_id":"CSV_CONNECTION_ID"}`.
It selects the active members belonging to that CSV connection in this
workspace and adds them **by hand**; later filter evaluation keeps them.
Repeating the step adds no duplicate memberships. Give `connection_id` or the
existing `member_ids`, never both. An explicit list remains capped at 500;
a server-selected CSV import is capped at 10,000, like Members' Select all.
Larger imports must be added in explicit batches. The file remains on the
machine running OCMGR; this does not add a browser upload service.

## Automatic statuses and snooze

Each status may include a member `filter`. The first matching status in vocabulary order wins on profile updates and segment refreshes, including explicit-only segments. A manually held status is never overwritten; no match retains the current value. Clearing a status lets the next evaluation assign one again. A filter cannot reference its own segment, or a segment that refers back to it. `list_segments.automatic_statuses` counts these rules.

```sh
ocmgr segments update Champions --statuses '[{"key":"seen","label":"Seen recently","tone":"healthy","filter":{"field":"contact.last_seen","op":"within_last","value":{"days":30}}}]' --json
ocmgr segments refresh Champions --json
ocmgr segments history Champions --json
```

History includes `status` transitions with `filter` or `manual` reasons and actor attribution. The Members tab marks statuses held by a person. Membership attribution and status ownership are separate: existing non-null statuses remain person-held on upgrade, with no invented setter ID.

Snooze changes visibility, not membership or automatic status ownership. `set_segment_member_status` accepts `snooze_until` (ISO instant or null to clear); omit `status` to preserve it. Segment-scoped member search and export hide future snoozes by default; `show_snoozed: true` / `--show-snoozed` and the Members tab toggle include them. Expired snoozes become visible without a job. No task object or message to a community member is created.

```sh
ocmgr segments set-status Champions <memberId> --snooze-until 2026-12-01T09:00:00Z --json
ocmgr members search --segment Champions --show-snoozed --json
ocmgr segments set-status Champions <memberId> --snooze-until null --json
```

### Most impact

`ocmgr members search --sort impact --json` and `ocmgr organisations list
--sort impact --json` order by contributions during the last ninety days.
The single weights table is `packages/core/src/impact.ts`: merged pull
requests, releases, resolved topics and accepted answers count 5; pull
requests, commits, issues, topics, discussions, questions, talks, events
organised, posts and articles count 3; RSVPs, event registrations and
attendance, comments, replies, reviews, answers and chat messages (Slack and
Discord write `message` for thread heads and replies alike) count 1;
reactions, stars, joins and presence count 0. Unknown types count 0, which is
why the table is keyed on the types the connectors write rather than on these
nouns. One type means two things and is weighted by the account's source:
`post_created` is a reply on Discourse and Flarum (1) and a post on Circle (3).
The event's type is read, never its payload. These fixed defaults are
an ordering only: no impact number is returned, exported or stored, even in a
member paging cursor. Organisation impact excludes staff when `team: false`.

`activity.*` conditions with `where.needs_reply` compare thread IDs within the
source instance. Separate forums may reuse a topic number without answering
each other's questions. A Slack export and Web API connection share replies
when both are pinned to the same `teamId`; unpinned connections stay separate.
The activity feed's filter and needs-reply marker use the same scope.

Saved segment filters reference tags and other segments by ID internally.
Tag and segment names cannot be UUID-shaped; creation and renaming refuse them
with USAGE. Existing UUID-shaped labels retain their distinct IDs on reads and
unchanged saves.
Continue supplying their names in `contact.tags`, `organisation.tags`,
`contact.segments`, or the legacy `--filter-tag` option; saving resolves the
name and refuses an unknown one with its path. Reads retain IDs in the filter
and return current names in `referenceLabels`, keyed by ID,
so a rename updates the builder's labels without changing membership. Automatic
status filters follow the same rule. Older saved filters are converted on their
next save; renaming a referenced label also pins its old references before the
name changes. Neither conversion emits segment membership movement.

A saved reference to a deleted tag or archived segment is a broken filter.
Evaluation preserves its existing memberships and emits no departure events;
reads identify the broken state. Saving a definition that names a deleted
reference is refused with its input path. Restore the reference or edit the
filter, then refresh the segment to resume evaluation.

Seen and contributed are different: `contact.last_seen` uses profile observation
and activity timestamps, including reactions and joins, and excludes presence-only
visits. Use `contact.last_visited` or presence filters for visits. The historical
stored `activeSince` segment key keeps
that meaning and maps to `contact.last_seen` (the public flat filter is now
`seen_since`). It does not become a contribution filter. `activity.*` fields
measure matching events, including reactions unless `where.types` narrows them;
they do not mean visits or exclusively member-initiated contributions.

Relative date windows are inclusive: `within_last` spans now minus N days through now; `within_next` spans now through now plus N days. `not_within_last` is the complement for members with a date; missing dates do not match.
