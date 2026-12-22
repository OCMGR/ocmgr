/**
 * The leaf of connection-activation.ts: what a holder needs (the stopped
 * statuses, the held marker, a locked status read) without the release, so a
 * module the release calls into can hold without an import cycle.
 */
import { HELD_UNTIL_ACTIVE_ISO } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';

/** Statuses that hold automatic work back. `error` is not one: it retries. */
export const STOPPED_STATUSES: readonly string[] = ['paused', 'disconnected', 'needs_reauth'];

/**
 * `next_attempt_at` of a row held until its connection is active again. Far
 * in the future rather than null, so the eligibility indexes that order by
 * `coalesce(next_attempt_at, …)` never reach it; never `infinity`, which the
 * driver does not read back as a date.
 */
export const HELD_UNTIL_ACTIVE = new Date(HELD_UNTIL_ACTIVE_ISO);

/** The connection's status, locked against a concurrent activation. */
export async function lockedConnectionStatus(
  tx: TenantTx,
  connectionId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ status: schema.connections.status })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('share');
  return row?.status;
}
