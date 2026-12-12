# Matching, and the judgment layer beside it

How two accounts become one member is ADR 0006:
a deterministic tier first (a verified email, a corroborated cross-reference, a
commit email, a self-verification), then additive log-odds over per-signal
weights, an auto-link at p ≥ 0.92 with an agreeing anchor, no hard disagree and
a resulting cluster of eight or fewer. Everything between the review floor and
that gate goes to a person. The weights are owned by the fixture harness
(`pnpm test:matcher`), not by prose.

A profile link typed into one account is evidence, not proof of ownership.
An unverified, one-sided link goes to review with its evidence and score, even
below the usual review floor or above the auto-link threshold. It cannot act as
an anchor or rescue a numbered-handle sibling pair. Verified ownership and
reciprocal profile claims still qualify for deterministic matching. A one-sided
claim also qualifies when guarded verified emails agree, or an exact full-name
match of sufficient rarity agrees alongside a near-matching photo. A handle,
workplace, shared URL or name alone does not supply that corroboration.
This is ADR 0006's 2026-12-09 amendment.

This page is about the **optional** layer beside it: an instance judgment
provider, which is off on every install until somebody switches it on
(ADR 0035).

## When a person knows better: manual links

The matcher proposes; a person decides. Most decisions are made on the review
queue, over pairs the matcher found. Some pairs it never finds — an old
account under a maiden name, a work and a personal GitHub with nothing in
common but the human — and for those there is **`merge_members`**
(ADR 0036):

```sh
ocmgr members merge <memberId> <otherMemberId> --reason "Same person — confirmed on a call" --json
# → "method": "manual", "pinned": true, "linkId": …
ocmgr merge undo <linkId> --force --reason "two people after all" --json
# → the pair split again, and a "not the same" recorded under negativeGroupId
```

- It writes **one link**, through the same engine path as a review decision
  (`writeMergeLink`), with `method: manual`, confidence 1 and `pinned: true`.
  The reason is optional. When supplied, it is stored on the link's evidence
  and the `members.merged` audit row. Actor and time are always recorded. The web has it as **Merge with…** on a member's
  page and **Merge two members…** on the review queue.
- **Pinned** means no system or import actor can remove it; a person can,
  with the `admin` scope and a reason, and that undo records that the two are
  not the same so the next `match --all` does not re-create it.
- **A standing "not the same" refuses it** (`CONFLICT`, exit 6) unless
  `override_assertion` / `--override-assertion` is passed; the assertion is
  then revoked, not deleted, with any supplied reason.
- **Two members who are already one is a no-op, on purpose.** When both ids
  already lead to one member — one was merged into the other, by the matcher
  or by a person, or the call is a retry of a merge that succeeded — it writes
  nothing (no link, no audit row, no `member.merged`) and answers
  `alreadyMerged: true` with exit 0 rather than a `CONFLICT`. What the caller
  asked for is already true, and an agent retrying a call whose answer it lost
  must not be told it failed. It also does not pin whatever link already joins
  them. Naming the *same* id twice is different: that is a mistake, and it is
  refused.
- **Explicit merges have no account cap**, whether made with `merge_members`
  or a review decision. The automatic matcher keeps its eight-account cap.
- **Nothing about scoring changes.** No weight, no gate, and no signal reads a
  manual link; ADR 0008's rules for CSV and generic rows are untouched, because
  a manual link is a person's decision rather than an automatic one, and it
  verifies nothing. `pnpm test:matcher` and `fixtures/baseline.json` are
  unchanged by it.

## GitHub commit authors

GitHub's commit API identifies the account attached to a commit. When it returns
no account, a Git author name and noreply address are self-reported. The connector
records a provisional author and a mention of the login. A profile lookup cannot
establish who authored that commit, including when the login has a new owner.

Blocking key version 12 rebuilds stored GitHub account claims from the provider's
own profile observations, including Enterprise Managed User logins with an
underscore and enterprise shortcode. An older unresolved commit's handle and
reference can still place a pair in review. Its numeric author ID alone cannot
establish account ownership. The repair also removes the unsupported handle and
profile reference from materialised member profiles. Workers repair stale keys
automatically. Run `ocmgr match --all --json` to run the repair from the terminal,
or `ocmgr profiles rebuild --json` to refresh the stored profiles directly.

Replaying a previously imported commit preserves its recorded activity and actor.
The rebuild changes future match decisions. If you find an earlier incorrect
merge, inspect the link and run `ocmgr merge undo <linkId> --reason "<reason>" --json`.
Legacy profiles fetched by an earlier release can look identical to profiles
collected for genuine account activity. Check the original commit's author
association when reviewing those cases.

## Employer-site evidence

A shared site is an employer site when it belongs to either account's corporate
email domain (or a parent) and at least two distinct addresses in the workspace
use that domain or its subdomains. Copies of one freelancer address count once.

Domain counts live in `employer_domain_counts` and move in the same transaction
as `identity_key_counts`: only the first holder of an address adds one, and only
the last holder's removal subtracts one. Delta upserts take domain rows in domain
order; different company domains do not share a settings-row lock. Empty domains
are removed. Matching probes only its requested domains with at least two addresses.

`workspace_settings.matching.employerDomainCounts` holds only a table-version
marker, published by an exclusive graph-fence rebuild. A cold shared reader derives
its answer from email count rows without publishing it; shared writers leave an
uninitialised cache alone. Worker startup and terminal key repair try the
exclusive fence without waiting to bootstrap a cold projection in a separate
transaction that commits before matching; the hourly `analytics.refresh` retries
a projection still cold, for example after a worker started during an import.
Fence contention leaves it for a later attempt. A bootstrap error is logged per
workspace without SQL or payloads and fails the hourly job after the remaining
workspaces and orphan maintenance have been tried. A matcher never bootstraps it or
retains that exclusive fence; it uses the read-only fallback while the cache is
cold. An exclusive read also bootstraps it, and recounts invalidate
both the marker and cached rows atomically. A completed exclusive key recount
rebuilds the projection, including a previously cold cache. No per-write path
updates settings. During a rolling upgrade, the database discards legacy JSON
snapshots. Older matchers read current key counts until they are upgraded.

Key version 6 invalidates rollback-era writers before their counts can be used.
Recounts invalidate the snapshot, and `restore --decisions` preserves the restored
database's matcher maintenance state rather than overlaying newer derived counts.

## What a scoped match costs

A scoped match (`ocmgr match --identity …`, or the `match.identity` queue) has
to honour every standing "not the same" that could block one of its merges. A
negative assertion recorded against *any* account of a member protects the
whole member, including accounts outside the blocking neighbourhood. So
`loadNegatives` in `packages/engine/src/match.ts` expands each member the match
touches into all of that member's accounts, then reads the assertions on those
accounts.

Both reads go in slices of 500. A scoped match over M members holding I
accounts between them makes ceil(M/500) + ceil(I/500) round trips. The count
grows with accounts, not with how many assertions exist. The automatic matcher caps account growth, but human merges are uncapped
and per-registration sources can hold many identities per account. A member
can therefore contain tens of thousands of identity rows. A scoped match touching
it makes one assertion read per 500 of its accounts. The answer is still
correct; the reads are what it costs. `ocmgr match --all` skips the expansion
and reads the assertions once. If a queued match is slow and one member in its
neighbourhood is that large, `ocmgr members explain <memberId>` shows how it got
there. Split the wrong accounts out before tuning anything.

## What it is, and what it is not

A judgment provider answers closed questions about a state we assemble and
returns a calibrated probability. OCMGR ships one adapter, `jev`, for
[TypeSafe](https://docs.typesafe.ai)'s System One model.

It is **not** a second matcher and it is **not** wired to anything. In this
release the provider is asked, the answer is stored with the hash of the
evidence it was about, and that is all: no score moves, no gate changes, no
link is made or withheld because of a judgment. The reason is in ADR 0035 —
the owner's own evaluation of the same model on a near-duplicate task found its
confidence was not calibrated there, and a miscalibrated probability wired into
a gate is a wrong merge. So: measure first, shadow second, act third, and never
on the provider alone.

## Turning it on

The operator configures `TYPESAFE_API_KEY` as a process secret on the API and
workers. Unset, no provider is constructed and nothing is sent. The optional
`TYPESAFE_JUDGMENT_MODEL` pins a model (default `jev-latest`).
`OCMGR_JUDGMENT_CAP_CALLS` defaults to **20000 calls per workspace per UTC
month, separately for matching and tone**. Zero sends nothing. One call can
carry fifteen pairs; a busy tone feed cannot consume matching's allowance.

Before setting the service's key, the operator runs the calibration on a
representative workspace in an isolated evaluation process with the key
already supplied securely by the operator:

```sh
ocmgr doctor --json                         # judgment check lists models, sends no state
ocmgr judgment eval --limit 300 --json      # read the calibration table
ocmgr tone eval --connection <id> --labels labels.csv --dry-run --json
ocmgr tone eval --connection <id> --labels labels.csv --json
```

Read both evaluations before enabling the service and after a model change.
For a report-shape demonstration without a key, use
`OCMGR_JUDGMENT_FAKE=1 ocmgr judgment eval --fixture --provider fake --json`.
The fake flag and a real instance key cannot coexist; fake answers never count
as real provider calls. Shadow mode is unchanged: no answer changes a match.

Every workspace defaults to enabled. An owner can opt out of both purposes:

```sh
ocmgr workspace settings set --no-judgment-enabled --json
ocmgr workspace settings show --json        # judgmentEnabled: false
ocmgr workspace settings set --judgment-enabled --json  # resume
ocmgr usage --json
ocmgr jobs status --json
```

REST/MCP use `set_workspace_settings` with `judgment: {enabled: false}`.
The change requires admin and writes an audit row. Settings → Matching offers
the same single switch; there is no customer key, provider picker or cap editor.
Usage reports calls, refunds and allowance, never a bill line. Its existing
current-month `judgment` and `tone` objects remain; each `months` entry also
carries both purposes so last month's recorded cap remains visible. Ops adds
`instanceJudgment`: this month's total calls/refunds, per-purpose totals and
the number of opted-out workspaces, without workspace identifiers, for the
instance operator only (`ocmgr jobs status`); hosted REST and MCP return
`null`, and a stdio MCP server refuses `get_ops_status`, which needs admin.

On upgrade, both former `jev` and `off` workspaces become enabled. BYO `off`
meant no key had been connected, not a processing objection; the owner accepted
this transition. Legacy connections become `disconnected` and their ciphertext
is retained but never read by the application. The owner stages the Fly secret;
without it, the upgraded instance sends nothing.

## What is sent

One closed yes/no question per pair — "Two accounts on two sources, with the
evidence a matcher found. Are they the same person?" — with the criteria in the
question and the evidence in the state. Per account the state carries:

| Sent | Never sent |
|---|---|
| source, handle, display name | an email address, or any part of one but the domain |
| bio, title, company, location | a phone number |
| non-self URLs | message text (it is not stored at all — ADR 0007) |
| the **domain** of an address | an avatar, or a URL to one |
| first seen, last seen | the matcher's own `p` |
| activity counts per kind | anything else: the contract is a strict object |

The last exclusion is method rather than privacy: a model told what the matcher
already thinks cannot be measured against it, and measuring it is the point.
`packages/engine/src/judgment-state.ts` is the only place this mapping happens.

## The calibration table

`ocmgr judgment eval` (tool `evaluate_judgment`, `GET /v1/match/judgment-eval`,
admin) walks **labelled** pairs and reports what the provider said about them.
It writes nothing — not a link, not a review item, not even a judgment row —
and it reads a stored shadow answer rather than paying for the same question
twice when the evidence has not moved and the answer came from the model that
answers now (`--refresh` asks again). Under the `jev-latest` alias, when a new
question comes back from a newer version than the stored answers, those stored
answers are asked again within `--max-calls`, so one table never mixes two
versions' numbers.

Two labelled sets:

- **`decisions`** (the default): every `match_decisions` row a person made,
  `merge` and `not_same`, joined back to the evidence the reviewer saw. It is
  the only labelled set that is about *your* community, and it grows every time
  somebody answers a card, so this is worth re-running monthly. A pair either
  of whose accounts belongs to an erased person is left out: nothing about it
  is sent.
- **`--fixture`**: the synthetic community's ground truth, so the number exists
  before a customer has a key and before anybody's real accounts are sent
  anywhere. It samples the review band and the gate's own links separately and
  evenly across each band's range of `p`, because the top of the queue is
  nearly all one class.

The report carries, per probability bucket, how many pairs landed in it and
what share of them really were one person; **AUC**, which says whether the
ranking is worth anything even when the numbers are not; **Brier**, which says
whether the numbers themselves are; and per threshold what the auto-link gate
would have done with the provider's yes required beside it (`assist`) and what
the provider would have done alone (`alone`). The second column is never
shipped. It is reported so the argument against it is on the page.

`truncation` says whether the pairs reached the state limit. A call's state is
held to `MAX_STATE_CHARS` (100,000 characters, about 30k tokens, inside the
provider's 32k-token state budget; the owner accepted it on 2026-10-01 over the
150,000 the hand-off first named). A state is never trimmed: a pair whose state
alone is over the limit is not sent and stays unjudged. The report measures
every labelled pair it could build a state for, reused ones included:
`states`, `overLimit` and `rate` (how many were over, and their share),
`overByMax` and `overByTotal` (by how many characters), `largest` (the biggest
single state) and `splitCalls` (calls sent with fewer than fifteen pairs because
the next one would have crossed the limit, which costs calls rather than
answers). A `rate` above zero on your own decisions is the number that would
reopen the limit.

### Reading one

A calibrated provider puts about 0.7 of the truth in the 0.7 bucket, and its
`assist` column holds the harness's precision floor at the threshold you would
choose. An uncalibrated one does not, and the answer is then to leave every
Phase C setting off — which is where they already are, because they do not
exist yet.

A bucket with few pairs in it says nothing at all. Neither does a run whose
`labels` are almost all `same`: ask for more pairs, or run it after a few weeks
of real decisions.

### The numbers on this page are not real numbers

The shape below is from the shipped **stand-in** provider, which is a
deterministic function of the same breakdown the state carries plus a
hash-derived wobble. It exists so that the report shape, the batching and the
arithmetic are provable on a machine with no account, and so that this page can
show what the command prints. It is selected only by `--provider fake` behind
`OCMGR_JUDGMENT_FAKE=1`, never from a setting or a connection.

```sh
OCMGR_JUDGMENT_FAKE=1 ocmgr judgment eval \
  --fixture 20000 --seed 7 --noise medium --limit 300 --provider fake --json
```

```
pairs 300, judged 300, calls 20, labels {same: 270, different: 30}
matcher gate on these pairs: 100 links, precision 1.000, recall 0.370
auc 0.692   brier 0.314

bucket      pairs  same   sameRate        threshold  assist (links/precision)  alone
0.0–0.1         2     0      0.000              0.70      13 / 1.000            53 / 1.000
0.1–0.2        19    18      0.947              0.80       7 / 1.000            18 / 1.000
0.2–0.3        72    57      0.792              0.90       4 / 1.000             6 / 1.000
…                                               …
0.9–1.0         6     6      1.000
```

`sameRate` is the share of a bucket that really was one person (`same / pairs`),
not model-human concordance. So 0.947 in the
0.1–0.2 bucket is the *worst* number on the page, not the best: the stand-in
said "probably two people" and nineteen times in twenty it was one. Read the
table as an illustration of the *format* and of nothing else. Every `recall`
on it, the gate's and the provider's alike, is divided by the same number —
every labelled `same` pair in the run, reported as `positives` — so that a run
the provider only half answered cannot flatter the assist by shrinking its own
denominator.

**The real numbers are produced by running the same command with a real key**,
against a real provider, on a workspace's own decisions:

```sh
ocmgr judgment eval --limit 500 --json > calibration.json
```

Until somebody has done that and read the result, nothing in OCMGR acts on a
judgment, and no threshold in ADR 0035's Phase C has a value.

## Shadow mode

With a provider on, `ocmgr match` asks about every pair that stays in the
review band and every pair the gate auto-links, best first, in batches of
fifteen. Each answer is stored in `judgments` with its provider, the model the
request named (`requested_model`: the pin or the alias), the version that
answered as the provider reported it (`model`), the question and the hash of
the state it was about. An answer is stored only when the provider reported
that version, so no row ever names `jev-latest` as its model. A stored answer
whose hash still matches, from the same provider and the model that would
answer now, is reused without another provider call or cap charge. With a
pinned model that means an answer requested under the same pin (or answered by
exactly that version): the provider's spelling of the version, `jev-1.13.0`,
need not be the string the pin was written as, and is not compared with it.
With the `jev-latest` alias it means the version this workspace's newest answer
*asked under the alias* came from, because every row asked under the alias
requested the same string and only the version that answered says which model
it was. An answer asked under a pin says what the pin means and is never read
as the alias's, so a workspace that switches from a pin to the alias asks about
its pairs once more before it reuses anything. When the alias moves, older
answers are asked about again from the run after the new version first answers.
A run with no new question learns nothing about the alias, so once the newest
answer is a week old a run asks about one pair anyway, and a quiet workspace
notices a move within a week and one run.
One run asks at most six hundred new questions. Reused pairs do not count
toward that, so a larger grey area is covered over successive runs, best first.
On the queue, a `match.identity` job sets aside the pairs whose stored answer
still stands before it cuts the rest into `judgment.shadow` jobs of fifteen, at
most twenty jobs per identity. Because that check runs inside the match, under
the workspace's graph fence, it looks at no more than four times as many pairs
as it may send (1,200), however many of them turn out to be answered already;
anything past either limit is reached by `ocmgr match`, whose walk runs after
the commit.
A run's report accounts for every pair it was handed: asked about, reused, or
`unasked` — the budget, the cap, the breaker, an answer with no reported
version, a pair one of whose accounts had gone by the time the pass read
it, and an answer whose row failed to insert because one of the accounts went
while the provider was answering.

```sh
ocmgr judgment list --pair <identityA> <identityB> --json
ocmgr review list --sort jev --json
ocmgr members explain <memberId> --json
```

The review card grows one line — "Jev: 0.91, jev-1.13.0, 2026-09-18" with
`current: false` when the evidence has moved since — and `explain_link` carries
the same line on a link whose pair was asked about. The item's score, its
priority and the queue's ordering rule are unchanged; `--sort jev` reorders the
page and nothing else, with unjudged items keeping their priority order behind
the judged ones.

Four properties are worth knowing before you rely on it:

- **An outage is silence, and a slow provider is silence too.** The pass runs
  **after the match has committed**, never inside its transaction: at a
  terminal as the last step of `ocmgr match`, and on the queue as a
  `judgment.shadow` job the match enqueues. So a provider that is down, slow or
  rate-limited leaves pairs unjudged and the match finishes exactly as it would
  have — where a pass inside the transaction would have held the workspace's
  graph fence and a pooled connection for as long as somebody else's endpoint
  took to answer. Two attempts of six seconds, `Retry-After` honoured and
  capped at thirty, a breaker after three consecutive failures, and a per-run
  budget of forty calls. A call the provider never answered — the connection
  failed, or it timed out before any response arrived — or answered with a 5xx
  gives its unit of the cap back, under the same row lock that spent it, once
  and never below zero (owner decision 2026-10-01, CF-mwxltjuh). A call it
  answered keeps its charge: any 2xx or 4xx (a 429 included), a body that would
  not parse, and a timeout after the response had started. The usage line's
  `refunded` counts the units given back this month; `calls` is already net of
  them. The breaker counts a refunded failure like any other.
- **Rows are append-only.** Changed evidence about one pair leaves a new row. Nothing
  updates or deletes one; the database refuses.
- **Erasure reaches them.** `redact_member()` clears the state hash and stamps
  `redacted_at` on every judgment about a pair the member was half of. The
  probability stays, as a review item's score does.
- **Off is off.** With no instance key, a zero allowance or `judgmentEnabled: false` — `match` assembles nothing, sends nothing and stores
  nothing, and its output is byte-identical to a build that has never heard of
  a judgment provider. `packages/engine/test/judgment-off.test.ts` holds that
  against a recording made before the shadow pass existed.

## Where the rest is written

ADR 0035 has the three phases, the field
list and the reasoning, including Phase C — the assist and veto gates — which
is **specified and implemented nowhere**. ADR 0006
carries the matching amendment. [docs/enrichment.md](enrichment.md) is the
sibling pattern: same vault credential shape, same cap discipline, same
"nothing bought is ever the reason two people are merged".
