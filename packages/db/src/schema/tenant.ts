/**
 * Shared building blocks for tenant tables (ADR 0004).
 *
 * `workspace_id` defaults from the `app.workspace_id` GUC that `db.tenant()`
 * sets, and every tenant table carries one `tenant_isolation` policy over it.
 * `current_setting(..., true)` returns '' (not NULL) once a SET LOCAL has been
 * seen in the session, so the value is wrapped in `nullif` — a missing GUC then
 * compares as NULL and yields zero rows instead of an "invalid uuid" error.
 *
 * FORCE ROW LEVEL SECURITY, grants and triggers live in the custom SQL
 * migrations; drizzle-kit does not model them.
 */
import { sql } from 'drizzle-orm';
import { pgPolicy, timestamp, uuid } from 'drizzle-orm/pg-core';

/** SQL for the current tenant, as the policies and column defaults see it. */
export const CURRENT_WORKSPACE_SQL = sql.raw(
  "nullif(current_setting('app.workspace_id', true), '')::uuid",
);

export const workspaceIdColumn = () =>
  uuid('workspace_id').notNull().default(CURRENT_WORKSPACE_SQL);

export const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/**
 * A row's write stamp, for every column an erasure dates a row by (ADR 0016,
 * `erasureSubjects`): the moment the row is written, not the
 * moment its transaction began. `now()` is the start, and a label, note or
 * value write takes the graph lock *after* it starts — so one that queued
 * behind a merge would be dated before that merge, and an erasure of
 * the merged-in person would read it as written before the survivor held their
 * accounts. `clock_timestamp()` is read when the row is inserted, which is
 * after any lock the writer waited on and after any read it decided from.
 *
 * Not for `members.created_at` and `identities.created_at`: ingest writes an
 * account and its member in one transaction, and the erasure reads "created
 * with its member" as those two stamps being equal.
 */
export const writeStamp = (name: string) =>
  timestamptz(name).notNull().default(sql`clock_timestamp()`);

export const uuidPrimaryKey = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);

/** The one policy every tenant table gets; `column` is `workspace_id` except on `workspaces`. */
export const tenantPolicy = (column = 'workspace_id') =>
  pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    using: sql`${sql.raw(column)} = ${CURRENT_WORKSPACE_SQL}`,
    withCheck: sql`${sql.raw(column)} = ${CURRENT_WORKSPACE_SQL}`,
  });
