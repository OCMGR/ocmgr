# Verint Community connector

REST reads over users, forums, threads and replies, paginated by `PageIndex` against each collection's reported `TotalCount`. Bodies are never retained; only titles, metadata and links reach the graph.

Configuration: `{"baseUrl":"https://community.example"}` plus optional `pageSize` and `unqualifiedDateOffset`. Run `ocmgr connection setup verint --json` for human steps and verification.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped:

- A **record with no usable ID**. `Id: 0` is Verint's system/placeholder account and `AccountStatus: 'All'` is what this connector asks for, so the row is expected — it used to fail the whole collection, four lines above a working skip path.
- A **record carrying an unzoned legacy timestamp** while no `unqualifiedDateOffset` is configured. No time is guessed, and one warning per page names the setting the operator needs, so the diagnosis survives.
- A **deleted, unapproved or anonymous** thread or reply — as it always was.

A page with **fewer rows than its reported total** is a warning, not a refusal: that is a record deleted between two requests, and refusing it made the outcome depend on whether the vendor's counter happened to be fresh, so the connection wedged at random. More rows than the total allows is still a contract break and still fatal. Content from a **different forum or thread** also still stops the run — a misconfigured scope, not a stranded record.

`stats.records` counts what the source sent rather than what survived parsing, and the page index advances the same way.

```sh
pnpm --filter @ocmgr/connector-verint test
pnpm --filter @ocmgr/connector-verint typecheck
```
