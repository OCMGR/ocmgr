import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/**
 * Erasure locks the event body before updating narrow publication evidence.
 * Writers use the same body-before-state order to avoid cross-table deadlocks.
 * These are locks, not body updates: publication state lives only on the narrow
 * table. Guarded state UPDATEs recheck after the wait with a fresh snapshot;
 * chunk writers use the equivalent ordered publication_locked CTE.
 */
export async function lockPublicationBodies(tx: TenantTx, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await tx.execute(sql`select id from outbound_events
    where workspace_id = ${tx.workspaceId} and id = any(${sql.param(ids)}::uuid[])
    order by id for update`);
}
