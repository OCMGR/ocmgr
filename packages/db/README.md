# @ocmgr/db

Drizzle schema, generated migrations, row-level security, the tenant handle and
the cluster mutations. Postgres 17 only (ADR 0002); `pg` (node-postgres) is the
driver because pg-boss, the one queue, already depends on it — one driver, one
pool implementation in the image.

## Migrations

Files under `migrations/` are **generated**: never hand-type a version prefix.

```sh
pnpm --filter @ocmgr/db db:generate            # diff src/schema against the last snapshot
pnpm --filter @ocmgr/db db:generate:custom     # empty file for SQL drizzle-kit cannot model
DATABASE_URL=postgres://… pnpm --filter @ocmgr/db db:migrate
```

`runMigrations(pool)` is exported for the CLI (`ocmgr migrate`) and the
test harness. Applying is idempotent; bookkeeping is in `drizzle.__drizzle_migrations`.
Roles, extensions, `FORCE ROW LEVEL SECURITY`, grants and triggers live in the
custom SQL migrations (`0000_…`, `0002_…`); tables, indexes and policies come
from `src/schema` via drizzle-kit. Migrations are expand/contract.

## The tenant rule (ADR 0004)

```ts
import pg from 'pg';
import { createDb, link, schema } from '@ocmgr/db';

const db = createDb(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await db.tenant(workspaceId, async (tx) => {
  const rows = await tx.select().from(schema.identities);   // only this workspace
  await link(tx, a, b, { confidence: 1, method: 'manual', createdBy: { type: 'user', id } });
});
```

Inside the callback the transaction runs as `ocmgr_app` with
`app.workspace_id` set for the transaction (`SET LOCAL` + `set_config(…, true)`),
so every tenant table filters itself and every insert defaults `workspace_id`.
Both reset at commit or rollback. A missing GUC yields zero rows, never all,
for the app role and for the (non-superuser) table owner alike.

`@ocmgr/db/system` is the only other entry point. It is a drizzle handle on
the pool's login role, bound by RLS but not by the app grants, for workspace
creation and cross-workspace jobs. Its import is restricted by Biome
(`noRestrictedImports` in the root `biome.json`); allowlist a directory in the
`overrides` block with a reason, and `test/system-import-guard.test.ts` will
hold you to it.

## Roles

| Role | Purpose | Can |
|---|---|---|
| login role (owns tables) | runs migrations, the pool logs in as it | everything on its own objects, subject to RLS unless superuser; is granted both roles below |
| `ocmgr_app` | what `db.tenant()` switches to | SELECT/INSERT on tenant tables; DELETE only on the derived `identity_keys*` and `avatar_hashes`; no DDL, no BYPASSRLS, `statement_timeout = 30s`. UPDATE is **column-scoped** on everything that carries history (see below) |
| `ocmgr_redactor` | the future `redact_member()` path (ADR 0016) | UPDATE of `observations(value, value_norm, redacted_at)`, `member_profiles(attrs, why, version, updated_at)`, `activity_events(payload)`, `audit_events(before, after, reason)`; the only role the append-only triggers let through. No code uses it yet |

UPDATE grants for `ocmgr_app`, by table: `links(removed_at,
removed_by_type, removed_by_id, reason, pinned)`, `negative_assertions(revoked_at)`,
`members(status, merged_into)`, `identities(member_id, first_seen, last_seen)`,
`profile_overrides(removed_at)`. `observations`, `audit_events` and
`match_decisions` are insert-only. A privilege check is cheaper and harder to
disable than a trigger, so grants are the primary mechanism and the triggers
below are the backstop for the owner-level paths a grant cannot reach.

Invariants the database enforces regardless of role: observations reject
UPDATE/DELETE (the redactor may UPDATE, never DELETE); no history table can be
DELETEd or TRUNCATEd (`TRUNCATE` fires no row triggers, so it needs its own);
links, negative assertions and audit events are immutable except for the
lifecycle columns above; links are never revived; pinned links refuse removal by
`system`/`import` actors; a link whose members are covered by an active negative
assertion is rejected; a tombstoned member always names the member that took its
identities, and never itself.

## Cluster mutations

`link`, `unlink`, `splitIdentity` and `rebuildMemberCache` in `src/cluster.ts`
take the per-workspace advisory lock (`lock_workspace(uuid)`, which owns the lock
namespace so nothing else in the database — pg-boss included — can collide with a
workspace), run `@ocmgr/core`'s pure functions on the loaded state, persist
the difference and return the events to publish. Take the lock *first* in any
transaction that mutates a cluster: rows locked before it can deadlock two such
transactions against each other.
`identities.member_id` is a cache; `rebuildMemberCache(tx, workspaceId)` is the
nightly rebuild-and-diff, and `{ apply: true }` repairs what it finds.

## Tests

`pnpm test` starts a `postgres:17` container with `docker run` (or uses
`DATABASE_URL` if set) and applies the migrations as a non-superuser owner so
`FORCE ROW LEVEL SECURITY` is real. Without Docker the Postgres suites skip
with a message; the enum and import-guard tests still run.
