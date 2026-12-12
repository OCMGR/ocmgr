# Vanilla connector

Native API v2 reader over `users`, `discussions`, `comments` and — with the Reactions add-on — each record's reactions. Keyset pagination on each stream's primary ID, with `sort` pinned so a live forum cannot shift the walk underneath it. Webhooks hydrate the canonical API record rather than trusting the delivery's own fields; a deletion notification is logged and existing graph history is retained.

Configuration: `{"baseUrl":"https://community.example"}`, plus optional `pageSize`, `reactions`, `fullSyncHours` and `trustEmailConfirmed`. Email addresses are unverified unless `trustEmailConfirmed` is true: Vanilla reports `emailConfirmed: true` for every account on a forum that does not require email confirmation, because that is the column's default. Credentials come from the connection vault, with `VANILLA_API_TOKEN` and `VANILLA_WEBHOOK_SECRET` as CLI environment fallbacks. Run `ocmgr connection setup vanilla --json` for human steps and verification.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped in a backfill page:

- A **GDPR-erased account**, whose `name` comes back `null` where the published schema types it as a string.
- A **post or comment with no record ID**, or whose expanded `insertUser` disagrees with its own `insertUserID` — what a purged author leaves behind.
- A **reaction row** that does not parse. One unreadable reaction used to discard the whole array.

Two things still stop the run, because skipping would hide them: a page whose primary IDs are not increasing, and a *full* page whose rows all lack the sort key — there the cursor genuinely cannot advance, and the error says so and names the stream. Webhook deliveries also still fail rather than succeeding emptily: one delivery is one named record, retryable on its own with nothing stranded behind it.

```sh
pnpm --filter @ocmgr/connector-vanilla test
pnpm --filter @ocmgr/connector-vanilla typecheck
```
