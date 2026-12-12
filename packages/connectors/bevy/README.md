# Bevy connector

Walks users, chapters, chapter members, chapter teams, events and attendees through tenant-supplied `resourcePaths` — Bevy's public reference does not publish the contract, so an HQ administrator confirms each path. Webhooks are authenticated by a configured secret header.

Configuration requires `baseUrl` and `resourcePaths`; `apiVersion`, `pageSize`, `webhookHeader`, `idp` and `ordering` are optional. Run `ocmgr connection setup bevy --json` for human steps and verification.

## Pagination is by a stable key

Requests carry `?ordering=id` (configurable through `ordering`; set it to `""` to send none). Bevy's envelope is Django REST Framework's, whose default order is newest-first, and paging an offset walk over that meant one signup mid-walk shifted every row by one — page 2 then returned rows page 1 already had and the overlap guard parked the cursor for good. Ascending immutable ID puts a new record at the *end* of the walk, where it shifts nothing.

DRF ignores `ordering` in silence on a view that has not enabled it, so the walk checks the IDs it actually got back are ascending and warns when they are not. Confirm the field in the same tenant reference the `resourcePaths` come from.

A **deletion** moves later rows backwards onto a page already read, however the list is sorted, and `previousIds` detects overlap rather than gaps. The cursor therefore carries the reported `count`; when it falls, the walk re-reads enough pages to cover the shift. Re-reading costs requests and nothing else, because activities dedupe on `externalId` and fragments are append-only.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped:

- A **record with no valid immutable ID**, in any stream.
- A **row naming two different people** — `user.id` and `user_id` disagreeing, which a merged account leaves behind. It is attributed to neither.
- A **chapter membership or team entry with no chapter**, and an **attendee naming no event**.
- An **object type this adapter does not map**, in a webhook delivery. Bevy re-delivers an unchanged body, so throwing rejected the same delivery forever and discarded the valid batches beside it each time.

A page shorter than its own reported count is a warning, not a refusal: a tenant that filters a suspended member out of `results` while still counting it is drifting, not breaking. A child record naming a *different* parent still stops the run — that is a misconfigured resource path, not a stranded record.

```sh
pnpm --filter @ocmgr/connector-bevy test
pnpm --filter @ocmgr/connector-bevy typecheck
```
