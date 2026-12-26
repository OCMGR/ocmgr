# Gainsight Customer Communities connector

Regional User and Community APIs. Walks `users`, then `topics`, `ideas` and `productUpdates`, hydrating each topic and its replies. Separate OAuth scopes cover the two APIs; `moderatorId` decides whether private content is visible.

Configuration: `{"baseUrl":"https://community.example.com"}` plus optional `region`, `moderatorId`, `idp` and `pageSize`. Run `ocmgr connection setup gainsight-cc --json` for human steps and verification.

## Badges

Badges arrive only through the `Yip.UserBadgeEarned` webhook. Subscribe it to the connection's callback URL with `?event=Yip.UserBadgeEarned`, like the other events. Each one becomes a `badge_granted` activity, which Datum shows in Milestones & events and does not count as a contribution.

The callback names the user and the badge, but has no award ID and no time. So:

- The date is when Datum received the callback, and the payload says so (`datedBy: received`).
- The key is the user ID and the badge ID. A repeated callback adds nothing, and neither does a badge that is taken away and earned again.
- Badges earned before the subscription are not imported, because the User API does not document when a badge was earned. Gainsight documents no callback for a badge that is taken away, so it stays.

## Completeness is proved, not assumed

Every list here is an offset walk against a window the vendor caps at 10,000 records, and all four pin `sort=createdAt` — paged without one while the tenant is live, an insert ahead of the offset pushes another row across a page boundary and it is never returned, and the overlap check is structurally unable to detect a skip.

`topics` proves it never reaches the cap by splitting a date range until each half fits, and refuses outright when a single day holds more than the cap. `ideas`, `productUpdates` and `/user` have no date filter to split, so reaching the cap ends those streams **loudly** — naming the limit and telling the operator to obtain a vendor export — rather than reporting a capped page as the end of the stream. `/user` has no documented sort either, which is why the cap warning is the only guard it gets.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped:

- A **user record with no usable ID**, which an anonymised account leaves behind. `users` is the first stream, so this used to mean `topics` was never reached either.
- A **reply whose author was hard-deleted** (`author: null`). These sit at the head of the pending queue, so the backfill could never leave that topic.
- A **topic with none of the four documented creation timestamps**, or **of a content type this adapter does not map**.
- A **topic the vendor no longer serves** — dropped on 403/404/410 only. A 500 or a rate limit keeps the checkpoint where it is, because a bad afternoon at the vendor must not erase a discussion.

```sh
pnpm --filter @ocmgr/connector-gainsight-cc test
pnpm --filter @ocmgr/connector-gainsight-cc typecheck
```
