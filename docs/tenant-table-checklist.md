# Adding a tenant table

Use a feature file under `packages/db/src/schema/` and export it from
`schema/index.ts`. Reuse `workspaceIdColumn`, `uuidPrimaryKey`, `timestamptz` and `tenantPolicy` from `schema/tenant.ts`;
check that the table's keys and references carry the intended workspace boundary.

1. Change the Drizzle schema, then run `pnpm --filter @ocmgr/db db:generate` to generate
   the migration and its journal entry. Never choose a migration version by hand.
2. Review the generated SQL. Follow the adjacent feature's custom SQL for
   `FORCE ROW LEVEL SECURITY`, role grants and any append-only triggers; those
   boundaries are not implied by the TypeScript column helpers.
3. Describe ownership, retention, and erasure in the pull request. Identify
   any new credential by name and scope only. Update the schema's secret-column
   inventory. Maintainers use these details to update the private inventories.
4. Add tenant-isolation and intended-role coverage beside the feature tests.
   Check erasure/export behavior where the table records personal data. A
   column an erasure dates rows by (ADR 0016) is a `writeStamp`, not
   `timestamptz(…).defaultNow()`: `now()` is when the transaction began.
5. Run `pnpm typecheck`, `pnpm lint`, the repository checks and the database
   and feature Vitest projects with `OCMGR_REQUIRE_DOCKER=1`. Review the generated
   migration, snapshot and journal together before committing them.

Pure unit tests can run without starting Postgres:

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run --project '* (unit)'
```

This selects the engine, database and repository unit projects. It does not
replace the database-backed checks in step 5.

## Changing a large table

For a derived completion marker, add a nullable column without a backfill in
the migration, and grant `ocmgr_app` UPDATE on that column only. For example,
`identities.keys_version` records the version of a derivation that left an identity
without key rows. The writer commits it with the count deltas. Inserting
key-bearing observations invalidates it, including during a binary rollback. Test rollback,
replay, tenant isolation and the ordinary app-role write.

Some migrations lock a table until they finish. On a busy table that lock is
an outage. Migration 0125 added a `GENERATED ALWAYS AS (…) STORED` column to
`outbound_events`, which rewrites every row under ACCESS EXCLUSIVE. It also
dropped and recreated an index without `CONCURRENTLY`, which blocks writes
while the index builds. From migration 0126 onwards,
`packages/db/test/migration-lock-lint.test.ts` refuses both shapes. It refuses
a STORED generated column added to a table the migration did not create. It
refuses `CREATE INDEX` or `DROP INDEX` without `CONCURRENTLY` on
`outbound_events`, `activity_events`, `observations`, `identities`,
`identity_keys`, `audit_events` or `inbound_events`. Build or drop the index
`CONCURRENTLY` in a migration whose first line is `-- ocmgr:no-transaction`.
Put a `DROP INDEX CONCURRENTLY IF EXISTS` before any `CREATE INDEX
CONCURRENTLY`, so an interrupted build is retried rather than left invalid.
Compute a derived value in the query, or in an ordinary column the code
writes, rather than in a STORED generated column.

Only for indexes our queries need on pg-boss's job tables, also mark the
generated online migration with
`-- ocmgr:pgboss-job-index` and supply one `CREATE INDEX CONCURRENTLY IF NOT
EXISTS <name> ON pgboss.job ...;` template, with a `WHERE state = '<state>' AND
name IN ('<queue>', ...)` predicate. The runner derives queue names from that
predicate and builds `CONCURRENTLY` on eligible physical leaves: the plain job
table, the DEFAULT/common partition, and dedicated LIST partitions whose bounds
include a named queue. Other queues' dedicated partitions get no index. Postgres
cannot build concurrently on a partitioned parent. The runner drops only invalid
indexes before retrying, under the migration session lock. Before pg-boss's
first boot there are no tables to index; worker startup reapplies these marked
templates after queue creation, including for a custom schema, and repairs
indexes lost to a pg-boss upgrade or table rebuild. Do not apply these templates
directly with psql. Indexes stay on leaves, so a new partition needs reconciliation
at worker startup; review these templates and run their plan tests on pg-boss
upgrades. They do not change pg-boss's managed constraints or queue policies.

The lint also refuses, on a table the migration did not create (CF-hevncxhs),
each statement that holds ACCESS EXCLUSIVE for as long as the table is big,
and its message names the alternative:

| Refused | Instead |
|---|---|
| `ADD CONSTRAINT … UNIQUE` / `PRIMARY KEY` | `CREATE UNIQUE INDEX CONCURRENTLY`, then `ADD CONSTRAINT … UNIQUE USING INDEX` |
| `ADD CONSTRAINT … FOREIGN KEY` or `CHECK` without `NOT VALID` | add it `NOT VALID`, then `VALIDATE CONSTRAINT` |
| `ADD COLUMN … UNIQUE` / `PRIMARY KEY` inline (CF-fhunfofg) | the column bare, then `CREATE UNIQUE INDEX CONCURRENTLY` and `ADD CONSTRAINT … USING INDEX` |
| `ADD COLUMN … CHECK (…)` / `REFERENCES …` inline | the column bare, then `ADD CONSTRAINT … NOT VALID` and `VALIDATE CONSTRAINT` |
| `ALTER COLUMN … TYPE` | a new column, backfilled in batches, with readers switched to it. A `varchar(n)` widened to `varchar(m)` (m ≥ n), or a `varchar`/`text` column turned to `text` or unbounded `varchar`, is accepted: Postgres makes those without a rewrite, and the lint reads the column's earlier type from the migrations before it |
| `ADD COLUMN … DEFAULT gen_random_uuid()` (or another volatile default) | the column without a default, then `SET DEFAULT`, then a batched backfill |
| `SET NOT NULL` on one of the large tables above | `ADD CONSTRAINT … CHECK (col IS NOT NULL) NOT VALID`, `VALIDATE CONSTRAINT`, then `SET NOT NULL` |

`ALTER TYPE … ADD VALUE` stays in the runner's transaction: it locks the type,
not a table, and a value added in one migration is usable in the next. When a lock really is acceptable, add
`-- ocmgr:lock-ok <reason>` to the migration and say why.

```sh
pnpm --filter @ocmgr/db exec vitest run --project unit test/migration-lock-lint.test.ts
```

## Removing or renaming a column or table

Expand and contract ship in different releases. A migration that drops or
renames a column, or drops or renames a table, that the previous release's code
still reads breaks every machine still running that code during a rolling
deploy: PR #61 shipped 0144 (expand) and 0146 (drop four `workspace_settings`
columns) together, and a machine on the old image failed every settings read
until it was replaced. So:

1. Release N stops reading and writing the column, and adds whatever replaces
   it (the expand). Deploy it to every instance you run.
2. Release N+1, or later, drops it (the contract). Its migration carries
   `-- ocmgr:contract-after <release> <why>`, naming the already-deployed
   release from step 1 as a commit sha, a `run-*` tag or a `v*` tag.

From migration 0147 on, `packages/db/test/migration-lock-lint.test.ts` refuses
a `DROP COLUMN`, `RENAME COLUMN`, `DROP TABLE` or `RENAME TO` on a table the
migration did not create unless that line is there. The same line is required
for `ALTER TYPE … RENAME VALUE`, `RENAME TO` or `SET SCHEMA`, `DROP TYPE`,
`DROP SCHEMA`, `ALTER VIEW … RENAME COLUMN`, `RENAME TO` or `SET SCHEMA`, a
`DROP VIEW`, `DROP MATERIALIZED VIEW` or `DROP FUNCTION` the migration does not
create again (a view re-created with fewer columns, or a function re-created
with other argument types, counts as dropped), an `ALTER COLUMN … TYPE` other
than widening a `varchar` or `text`, and `ALTER TABLE … SET SCHEMA`. Every name
in a `DROP` list is checked, and a hand-written chunk is read statement by
statement (a `;` inside a string or a `$$` body does not end one). The check cannot see which
code a release reads; the line is where whoever writes the migration checks.
0146 shipped before the rule and is not edited: a multi-machine instance
upgrading across it stops the old machines before the new image migrates.

```sh
pnpm --filter @ocmgr/db exec vitest run --project unit test/migration-lock-lint.test.ts
```

Member search and whole-community team sets share a narrow read exception:
`ocmgr_member_search` is a non-login, non-BYPASSRLS function owner with SELECT on
only the workspace, member id, search vector, attrs and why columns of
`member_profiles`, and the workspace, identity id, field and normalised value
columns of `observations`. Its `member_search_read` and
`team_email_candidates_read` policies permit indexed candidate discovery; the app cannot
assume that role, and the migration owner has SET-only, non-inherited membership.
`public.member_search_candidates` and `public.team_email_candidates` return ids only and enforce
`app.workspace_id` in every arm (missing or empty means no rows), with a fixed
`pg_catalog, pg_temp` search path. Historical handles are probed only for the
rich member list. The caller still applies its original RLS-protected
search predicate. FORCE RLS applies to the migration owner too, so a definer
owned by that role alone would still prevent non-leakproof index conditions.
Team candidates intentionally include unverified and redacted sightings; the
caller reapplies verification, redaction and connection email trust. The team
index starts with `workspace_id`, then the domain expression; neither is pinned
by its partial predicate (email fields and an address containing `@`).
Add new restricted function owners to the restore ownership inventory in
`packages/cli/src/commands/restore-analytics.ts` and the archive role check in
`restore.ts`: restores use `--no-owner`, so verification and repair must put
these functions back under their restricted role.

## Database schema migrations

Generate schema changes with `pnpm --filter @ocmgr/db db:generate --name NAME`.
Use `db:generate:custom --name NAME` for grants, triggers or a separate online
index step; never allocate migration numbers by hand.

The runner uses the Drizzle journal and ledger, serialises runners with a
session advisory lock, and commits each ordinary migration atomically.
`--> statement-breakpoint` separates statements; it does not disable transactions.
An online index migration must start with `-- ocmgr:no-transaction` on its first
line. Its statements run separately and its ledger entry is written only after
all succeed. Keep schema changes and grants in an earlier transactional file.

Nontransactional migrations must be safe to retry after partial execution.
For a new concurrent index, put `DROP INDEX CONCURRENTLY IF EXISTS` before
`CREATE INDEX CONCURRENTLY`, separated by a breakpoint. This also removes an
invalid index from an interrupted build; `CREATE ... IF NOT EXISTS` alone would
silently keep it. Use this only for the new index, never to replace a constraint.
Run `ocmgr migrate` again after a failure, then `ocmgr doctor --json` to verify.

## Member activity ranking projection

`member_activity_ranks` is tenant-owned derived state, not activity history. It
holds a positive twelve-week count and the `last_seen` tie-break per active,
unerased member. The existing hourly `analytics.refresh` job computes the new
set once, upserts only new or changed counts/tie-breaks, and deletes only rows
absent from that set, atomically per workspace. Ordinary `refreshAnalytics`
refreshes the calling workspace too. No previous generations are retained.
The window is the current calendar week plus the preceding eleven weeks, with
the same half-open boundaries and erasure guards as the live Members histogram.

The unfiltered `most_active` list uses the ranking index. Order can lag new
activity by one hourly refresh interval (longer if refreshes fail); displayed
counts, histograms, last-seen values, staff/bot exclusions and erasure checks
remain live. Only positive counts have stored ranks. Zero-count and newly
missing members share the tail ordered by live last-seen (nulls last), then id.
At refresh this is the same order zero-count rows would have in live ranking,
without storing them. An empty projection uses live ranking, including when a
workspace has members but no activity; the activity aggregate is empty there.
A workspace that has never refreshed therefore still has a useful first page. Explicit selections, including `team: true`, keep live ranking. Keyset
walks are stable within a database snapshot, not across hourly refreshes.

FORCE RLS and the ordinary tenant policy protect every read and write. The
composite member foreign key includes the workspace. The app may select,
insert, update and delete derived rows; the redactor may select and delete only.
Erasure immediately deletes affected current and historical holders' rows,
including live holders of erased twins. Refresh takes a shared graph fence
against erasure/merge/split and a tenant advisory lock against another refresh.
Surviving holders are rebuilt on the next refresh. Member exports continue to
use live source facts; this replaceable ranking is not an exported fact or a
new read surface. There are no credentials or secret columns, no AUTH_TABLES
exception, and no cross-tenant refresh role.
