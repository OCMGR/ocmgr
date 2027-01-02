import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import type { Tx } from './tenant.js';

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

/**
 * The time now, by the database's clock. For a merge or an undo: read it once,
 * after the locks, and give it to everything that the merge writes.
 *
 * Not `new Date()`, because segment memberships open and close by the database's
 * clock, and the two are never equal: an undo, an erasure and the Outcomes
 * compare them. Not `now()` either, which is from before the wait for a lock.
 */
export async function clockNow(tx: Tx): Promise<Date> {
  const { rows } = await tx.execute<{ at: Date | string }>(sql`select clock_timestamp() as at`);
  const at = rows[0]?.at;
  if (at === undefined) throw new Error('The database clock returned no row');
  return new Date(at);
}
