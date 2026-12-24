/**
 * Shared SQL for tracked-link reads (ADR 0046).
 */
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RequestRefusedError } from './errors.js';

/**
 * A timestamp as a keyset cursor must carry it: every microsecond, in UTC. Through
 * a JavaScript `Date` a row keeps only its millisecond, so a cursor taken from one
 * sits before or after its neighbours in that millisecond and a page skips them or
 * repeats them.
 */
export const cursorInstant = (column: SQL): SQL =>
  sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type Order = 'newest' | 'oldest';

/** Preserve the existing two-field descending cursor. Ascending pages also carry their order. */
export function encodeLinkCursor(at: string, id: string, order: Order = 'newest'): string {
  return Buffer.from(JSON.stringify(order === 'newest' ? [at, id] : [at, id, order])).toString(
    'base64url',
  );
}

const cursorAt = z.iso.datetime().refine((at) => !at.startsWith('0000-'));
const newest = z.tuple([cursorAt, z.uuid()]);
const oldest = z.tuple([cursorAt, z.uuid(), z.literal('oldest')]);

export function decodeLinkCursor(cursor: string, order: Order = 'newest'): [string, string] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const [at, id] = (order === 'newest' ? newest : oldest).parse(value);
    return [at, id];
  } catch {
    throw new RequestRefusedError('USAGE', 'cursor is not one this list returned.');
  }
}

/** Retention folds only clicks without a recipient. Keep that cohort separate
 * before compaction too, including after a recipient loses its identity through erasure. */
export const previousLinkClick = sql`lag(c.clicked_at) over (
  partition by c.link_id, (c.recipient_id is null), c.visitor_day_hash order by c.clicked_at)`;

/** Whether stale statistics make the planner's joins over these tables worth refusing (ADR 0039). */
export function attributionPlanRecovery(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [
      schema.identities,
      schema.activityEvents,
      schema.linkClicks,
      schema.conversionAttributions,
    ].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'attribution_read_sample',
    })),
  );
}
