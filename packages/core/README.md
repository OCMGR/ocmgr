# @ocmgr/core

Pure domain logic for ocmgr: types, normalisers, blocking keys, scoring,
clustering (union-find), survivorship and review-queue rules.

## The invariant: no I/O

Nothing in this package performs I/O. No database, network, filesystem, clock,
environment or randomness. Every export is deterministic in its inputs; anything
time- or id-dependent (`now`, member and link ids, key counts, cluster sizes) is
passed in by the caller. The only runtime dependency is `zod`.

`ClusterIndex` is the one piece of mutable state, and it is state the caller
owns: it holds a graph you build up and read back, and the same construction and
sequence of calls always produces the same graph, deltas and audit records. Every
other export is a pure function.

That is what makes the matcher testable and replayable: the fixture harness,
the nightly re-evaluation and the audit log all run the same functions over
the same inputs and expect the same outputs.

## Modules

| Module | What it does |
|---|---|
| `types.ts` | Zod schemas and inferred types: `IdentityFragment`, `ActivityEvent`, `Identity`, `Observation`, `Link`, `NegativeAssertion`, `ReviewItem`, `ScoreBreakdown`, `MemberProfile` with its `why` record. |
| `normalise/` | Name, handle, email, URL and company-domain normalisers; Jaro-Winkler, token Jaccard, trigram similarity; a Metaphone-style phonetic key; Latin transliteration. All hand-written. |
| `blocking.ts` | Blocking keys per identity and `candidatePairs()` with caps, same-member and negative-assertion exclusions, and reporting of dropped over-cap keys. |
| `score.ts` | Deterministic tier (verified email, commit email, cross-reference, self-verification, with guards) and the additive log-odds tier with rarity scaling and the anchor-gated auto-link decision. `DEFAULT_SCORING` holds the plan's weight table. |
| `cluster.ts` | `ClusterIndex`, a mutable graph whose operations cost the clusters they touch and return a `ClusterDelta` of exactly the rows that changed; the same operations as pure functions over an immutable `ClusterState` (`applyLink`, `removeLink`, `splitIdentity`, `undo`); `components` and `verifyCache` for the whole-graph rebuild. |
| `survivorship.ts` | Per-field golden record: override > source rank > observed_at > completeness; multi-valued fields union with provenance; `why` per field. |
| `review.ts` | Priority, skip/reopen rule, `link.weakened` rule, queue ordering. |

`pnpm test` runs the unit tests. `pnpm test:matcher` runs the gate: the build
plan's worked scoring examples in this package, then the synthetic-fixture
precision/recall harness in `fixtures/` over 20k generated humans at three noise
levels (about 20 seconds). Changing a weight, a normaliser or a rule means
running it and reporting precision and recall before and after — ADR 0006 gates
on precision ≥ 0.98 and recall ≥ 0.85.
