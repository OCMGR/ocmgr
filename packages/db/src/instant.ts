import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';

/** For `to_char`, on a timestamp already in UTC. */
export const INSTANT_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';

/**
 * A timestamp as text, in UTC and with all six fractional digits. Use it for a
 * cursor, a bound or anything compared as text: the strings sort as the
 * instants do. Through a JavaScript `Date` a row keeps only its millisecond, so
 * a page taken from one skips or repeats its neighbours in that millisecond.
 */
export const instantKey = (at: SQL | SQLWrapper) =>
  sql<string>`to_char(${at} at time zone 'UTC', '${sql.raw(INSTANT_FORMAT)}')`;

/**
 * The same instant for a reader: `.sssZ` on a whole millisecond, and every digit
 * otherwise. The width varies, so never sort or compare these as text.
 */
export const displayInstant = (at: SQL | SQLWrapper) =>
  sql<string>`regexp_replace(${instantKey(at)}, '000Z$', 'Z')`;

/** {@link displayInstant}, for text {@link instantKey} already read. */
export const displayInstantText = (at: string) => at.replace(/000Z$/, 'Z');
