import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';

/**
 * A trailing activity window includes both endpoints. Keep the timestamp
 * column bare for index scans. Callers with an existing snapshot, calendar
 * boundary or sub-millisecond cutoff can supply those exact instants.
 */
export function activityWindow(width: number | SQL | { since: SQL }, end = sql`now()`) {
  const start =
    typeof width === 'number'
      ? sql`${end} - make_interval(days => ${width}::int)`
      : 'since' in width
        ? width.since
        : sql`${end} - ${width}`;
  return {
    start,
    end,
    includes: (time: SQLWrapper) => sql`${time} between ${start} and ${end}`,
  };
}
