import { type AnyColumn, inArray, type SQL, sql } from 'drizzle-orm';

/** Above this many values the array form is used, so the texts stay few. */
export const IN_SET_LIST_MAX = 4;

/**
 * `column` is one of `values`, written so the plan is kept (ADR 0053,
 * "Planning"). Postgres plans `= any($1)` for an array of ten, which costs
 * more than the plan for the one or two ids a delivery names, so it never
 * settles on the generic plan and plans the statement on every execution. Up
 * to `IN_SET_LIST_MAX` values are written as a list instead: one text per
 * count, each planned once per connection. An empty set is the caller's to
 * avoid.
 */
export function inSet(column: AnyColumn, values: readonly string[], type: 'uuid' | 'text'): SQL {
  if (values.length > 0 && values.length <= IN_SET_LIST_MAX) return inArray(column, [...values]);
  return type === 'uuid'
    ? sql`${column} = any(${sql.param([...values])}::uuid[])`
    : sql`${column} = any(${sql.param([...values])}::text[])`;
}
