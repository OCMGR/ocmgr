import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNotNull, sql } from 'drizzle-orm';

/**
 * A fix (reconnect, resume, a settings or credential edit) makes a failing
 * presence source worth trying now, not after the rest of its backoff. Only a
 * failing, enabled Discourse source moves; the failure streak itself is
 * cleared by a successful poll or explicit presence configuration.
 *
 * Call after locking the connection row (connection → source). Advance the
 * revision without resetting the cursor: an older in-flight poll must not
 * replace this wake with its failure delay or commit a page using old credentials.
 * Both success and failure commits in syncPresence check this revision. If a
 * failure locks the source first, this update waits and then wakes its result.
 */
export async function wakeFailingPresence(tx: TenantTx, connectionId: string, now = new Date()) {
  await tx
    .update(schema.presenceSources)
    .set({ nextPollAt: now, revision: sql`${schema.presenceSources.revision} + 1` })
    .where(
      and(
        eq(schema.presenceSources.connectionId, connectionId),
        eq(schema.presenceSources.enabled, true),
        eq(schema.presenceSources.mode, 'discourse'),
        isNotNull(schema.presenceSources.failingSince),
      ),
    );
}
