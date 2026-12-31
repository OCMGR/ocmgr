import { postgresMicrosecondBound, preciseIsoTimestamp } from '@ocmgr/core';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { publicationTimestamp } from './publish-stamp.js';

/** Retain PostgreSQL precision while keeping the usual millisecond spelling. */
export const deliveryTimestamp = (column: SQLWrapper) =>
  sql<string>`regexp_replace(${publicationTimestamp(column)}, '000Z$', 'Z')`;

/** For stored timestamps, >= and < both need the ceiling of a finer bound. */
export function eventCutoff(value: string, rounding: 'ceil' | 'floor'): string {
  return postgresMicrosecondBound(
    preciseIsoTimestamp(value, new Date(value).toISOString()),
    rounding,
  );
}
