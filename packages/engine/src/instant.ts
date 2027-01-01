import { postgresMicrosecondBound, requestInstant } from '@ocmgr/core';
import { type SQL, sql } from 'drizzle-orm';
import { InvalidInstantError } from './errors.js';

/** Fixed width for chronological ordering across independently read pages. */
export const instantKey = (at: SQL) =>
  sql<string>`to_char(${at} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Keep the familiar millisecond spelling when no extra precision is needed. */
export const displayInstant = (at: SQL) =>
  sql<string>`regexp_replace(${instantKey(at)}, '000Z$', 'Z')`;

/**
 * PostgreSQL's JSON timestamp output is ISO regardless of DateStyle. Keep the
 * member cursors' existing UTC spelling, including the space separator for
 * years beyond 9999 and all significant digits of the fractional second.
 */
export const memberTimestamp = (at: SQL) =>
  sql<string | null>`replace(replace(to_json(${at}) #>> '{}', 'T', ' '), '+00:00', '+00')`;

/** Request bounds must name a year and default to UTC on every host. */
function readInstant(field: string, value: string) {
  const read = requestInstant(value);
  if (read === undefined) throw new InvalidInstantError(field, value);
  return read;
}

export function parseInstant(field: string, value: string): Date {
  return readInstant(field, value).at;
}

/** Inclusive PostgreSQL bounds. A finer cutoff falls between two representable microseconds. */
export function parseInstantBound(
  bound: 'since' | 'until',
  value: string,
  field: string = bound,
): string {
  return postgresMicrosecondBound(
    readInstant(field, value).text,
    bound === 'since' ? 'ceil' : 'floor',
  );
}

export { InvalidInstantError } from './errors.js';
