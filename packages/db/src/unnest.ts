import { type SQL, sql } from 'drizzle-orm';

type ArrayType = 'uuid' | 'text' | 'boolean' | 'timestamptz';
type ArrayValue = string | boolean | null;

/**
 * A bounded row slice as `unnest($1::type[], ...) as input(column, ...)`.
 * Each column is one bind parameter, regardless of the row count. Callers own
 * the INSERT/SELECT, defaults and conversions (ISO dates, JSON text); null
 * elements stay SQL NULL. Use text arrays and cast JSON per element in SELECT.
 */
export function unnestRows<Row>(
  rows: readonly Row[],
  columns: readonly (readonly [name: string, type: ArrayType, value: (row: Row) => ArrayValue])[],
): SQL {
  return sql`unnest(${sql.join(
    columns.map(([, type, value]) => sql`${sql.param(rows.map(value))}::${sql.raw(type)}[]`),
    sql`, `,
  )}) as input(${sql.join(
    columns.map(([name]) => sql.identifier(name)),
    sql`, `,
  )})`;
}
