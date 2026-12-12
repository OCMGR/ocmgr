import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, or } from 'drizzle-orm';
import { HELD_UNTIL_ACTIVE } from './connection-status.js';

/** A provider can now answer: wake holds and invalidate attempts about to hold. */
export async function releaseEnrichmentHolds(tx: TenantTx): Promise<void> {
  await tx
    .update(schema.enrichmentRequests)
    .set({ nextAttemptAt: new Date(), lastStatus: 'busy' })
    .where(
      and(
        eq(schema.enrichmentRequests.pending, true),
        eq(schema.enrichmentRequests.manual, false),
        or(
          eq(schema.enrichmentRequests.nextAttemptAt, HELD_UNTIL_ACTIVE),
          eq(schema.enrichmentRequests.lastStatus, 'running'),
        ),
      ),
    );
}
