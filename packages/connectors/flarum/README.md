# Flarum connector

JSON:API reader over `users`, `discussions` and each discussion's `posts`, paginated by offset with core's own sort keys. The token's acting user is verified against `userId` before the first page. Only visible, approved comments past the opening post become activities.

Supports stable Flarum 1.8.x and 2.x releases, plus numbered 2.x betas and release candidates (for example, `2.1.0-beta.5` and `2.0.0-rc.1`). Alpha and development builds are unsupported.

For a token created in Flarum account settings, choose `authMode: "access-token"` and leave the user ID and version blank. If the forum hides its version, choose `1.8` or `2.x` in **Advanced settings**. Use `2.x` for betas and release candidates too. A selection cannot override an incompatible version reported by the server.

Existing connections keep their saved `2.0` or `2.1` value and import checkpoint. Both accept the same releases as `2.x`. No configuration change is needed when upgrading within 2.x.

Configuration: `{"baseUrl":"https://forum.example","version":"1.8","userId":"9"}` plus optional `pageSize`. Run `ocmgr connection setup flarum --json` for human steps and verification.

## What gets skipped

A record this connector cannot use costs that record and nothing else. It is never a throw: `packages/engine/src/backfill.ts` wraps a connector throw as a `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor is never advanced and the same page replays forever — the connection wedges with no automatic recovery, and every record behind that page becomes unreachable. Skipped rows are counted into `stats.skipped` and each reason appears once in the page's `warnings`, so a short import is visible in the run log instead of looking complete.

Skipped:

- A row of an **extension-provided resource type**, or with an **ID outside core's own `/^[1-9]\d*$/`**. One of these used to discard the other forty-nine valid rows on its page.
- A **post whose discussion relationship is absent** from the include. This is distinct from one naming a *different* discussion, which is a scope failure and still stops the run — the two were indistinguishable before, because the relationship reader returns `undefined` for both.
- A post that is **hidden, unapproved, not a comment, the opening post, or without an author or a readable timestamp** — as it always was.

The pagination offset and `stats.records` both count what the source *sent*, not what survived parsing: a page whose rows were all unusable still advances rather than stalling on the emptiness it left behind.

```sh
pnpm --filter @ocmgr/connector-flarum test
pnpm --filter @ocmgr/connector-flarum typecheck
```
