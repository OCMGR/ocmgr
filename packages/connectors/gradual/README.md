# Gradual connector

Four incremental change feeds — `users`, `event-attendees`, `course-enrollments`, `course-certificates` — walked in sequence behind opaque cursors, plus outbound webhooks for the documented event types. Change feeds carry current rows and timestamped facts, not every intermediate lifecycle event.

Configuration: `{"baseUrl":"https://community.example.com"}` plus optional `pageSize`, `startTime` and `webhookEventMappings`. Credentials come from the vault, with `GRADUAL_CLIENT_ID`, `GRADUAL_CLIENT_SECRET` and `GRADUAL_WEBHOOK_SECRET` as CLI environment fallbacks. Run `ocmgr connection setup gradual --json` for human steps and verification.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Because the four feeds are walked in sequence, a stranded row used to cost not only its own feed but every feed behind it. Skipped:

- A **row missing its envelope** — no `id`, no boolean `removed`, or an `updatedAt` this connector cannot read.
- A **row whose two immutable identifiers disagree**, which an account merge leaves behind. It is attributed to neither person.
- An **anonymised-but-live attendee**, which names no `userId`.
- An **attendee with no `eventId`**, and every attendee of an **event with no canonical `eventUrl`** — the unusable event is remembered for the page, so its other attendees are dropped without re-fetching it each time.
- A **row naming no course or certificate** on the feed keyed by one.

A malformed timestamp no longer stops anything: no activity is invented for it, which is what the feed parsers already did for a missing one. Event details that come back naming a *different* event still stop the run — that is a contract break, not a stranded record — and so does a single webhook delivery with no usable occurrence time.

```sh
pnpm --filter @ocmgr/connector-gradual test
pnpm --filter @ocmgr/connector-gradual typecheck
```
