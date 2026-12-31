# Which write paths announce events

Subscribers read the outbound event log ([event catalogue](https://ocmgr.com/docs/events/catalogue), [when Datum sends events](https://ocmgr.com/docs/events/operations#when-datum-sends-events)). This page is the contributor version: which code paths write the rows those events describe, and which stay silent on purpose. `test/event-write-paths.test.ts` checks it against the code.

## Which write paths emit

All ordinary ingest routes converge on the same transactional recorder.
Re-reading an existing activity does not announce it again. No payload or
personal-data gate changes are part of destination management.

| Path | Event path | Silent cases |
|---|---|---|
| Ingest | `ingest.ts` &rarr; `recordEvents` &rarr; member, identity and activity created | Existing dedupe keys |
| Backfill and CSV | `backfill.ts` &rarr; `ingest` | Existing dedupe keys |
| Inbound and replay | `inbound.ts` &rarr; `ingest` | Duplicate or erased deliveries |
| Pieces poll | `piece-jobs.ts` &rarr; `ingest` | Existing dedupe keys |
| Profile recompute | `profiles.ts` &rarr; `recordMembersUpdated` | Unchanged attributes |
| Merge and split | `review-decide.ts` / `unmerge.ts` &rarr; member hooks | No-op link changes |
| Erasure | `redact.ts` &rarr; `recordMemberRedacted`, and `member.updated` for another member that loses a tag or a custom value | Already erased |
| Tags, explicit segments and custom fields | `labels.ts` / `segments.ts` &rarr; shared membership event helpers | An idempotent re-tag |
| Segment membership | `segment-membership.ts` &rarr; `recordEvents` | No membership transition |
| Organisations | `organisations.ts` &rarr; `recordOrganisationEvents` | Unchanged rebuilds; historical refreshes |
| Presence | `presence.ts` | Presence is not contribution activity |
| Historical migration | `migration/apply.ts` with `historical: true` | Historical import is silent; native cutover resumes normal events |

### The modules that write the rows

The table above is how the paths read; the list below is what the code does,
and `test/event-write-paths.test.ts` checks it by **discovering** every module
that inserts a row this catalogue promises an event about — an activity, a
member, an identity, a tag, a segment membership, an organisation — rather than
by trusting a list somebody typed. A new module that writes one of those rows
and announces nothing fails that test until it either records the event or is
classified here with a reason.

| Module | Announces |
|---|---|
| `packages/engine/src/fragments.ts` | `identity.created` when a provenance carrier is created directly on an existing member; corrections do not create or merge people. |
| `packages/engine/src/manual-activity.ts` | `identity.created` once when a manual actor is created on the existing member. No phantom member or merge event; ingest announces `activity.created`. |
| `packages/engine/src/ingest.ts` | `member.created`, `identity.created`, `activity.created` |
| `packages/engine/src/labels.ts` | `member.updated` |
| `packages/engine/src/label-returns.ts` | `member.updated`, `segment.member_entered`, `segment.member_left`, for what an undone merge gives back, and for what `sendLabelsHome` sends to its person each hour |
| `packages/engine/src/segments.ts` | `segment.member_entered`, `segment.member_left`, `member.updated` through `segment-membership.ts`, for actual transitions only |
| `packages/engine/src/segment-membership.ts` | `segment.member_entered`, `segment.member_left`, `member.updated` |
| `packages/engine/src/organisations.ts` | `organisation.created`, `organisation.updated`, `organisation.dissolved`, for organisations a non-historical rebuild or refresh actually created, changed or dissolved; changed enrichment headcounts also emit `organisation.updated`. |
| `packages/db/src/cluster.ts` | Nothing. Below the events layer: the matcher and the review queue record the merge. |
| `packages/db/src/cluster-persist.ts` | Nothing. Below the events layer: the matcher and the review queue record the merge. |
| `packages/db/src/labels.ts` | Nothing. Below the events layer: a merge moves the loser's tags and segments to the survivor and returns the changes, which the merge path records. |

