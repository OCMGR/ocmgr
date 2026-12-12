# Bettermode connector

GraphQL reads over members, posts, replies and reaction participants, walked as a task queue so a child page resumes before its parents continue. An installed app authenticates with client credentials against the US or EU endpoint; webhooks are signed with the app signing secret.

Configuration: `{"networkId":"..."}` plus optional `region`, `spaceIds`, `pageSize` and `discoveryAfter`. Run `ocmgr connection setup bettermode --json` for human steps and verification.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped in a backfill page:

- An **anonymous post whose author ID the source redacted**. `createdById` is nullish for exactly this reason: the parser is written for an absent author in two places, and a required field rejected the row before either could run.
- A **member row with no readable `createdAt`/`updatedAt`**. No date is invented for it.
- A **reaction participant the source has deleted**.

A record from **another network** still stops the run: that is a misconfigured connection, not a stranded record. So does either parser on the webhook path, where one delivery is one named record, retryable on its own with nothing stranded behind it.

```sh
pnpm --filter @ocmgr/connector-bettermode test
pnpm --filter @ocmgr/connector-bettermode typecheck
```
