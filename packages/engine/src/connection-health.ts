import { afterTenantCommit, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** Defer the legacy INSERT trigger's write until all ingest locks are released.
 * Read stored timestamps after commit, including duplicates on replay. A failed
 * savepoint, erasure or rolled-back transaction cannot report an incoming event.
 * A crash before this callback leaves health stale until those activities are replayed.
 */
export async function deferConnectionHealth(
  tx: TenantTx,
  connectionId: string,
  externalIds: readonly string[],
): Promise<void> {
  if (!externalIds.length) return;
  afterTenantCommit(
    async (committed) => {
      await committed.execute(sql`set local lock_timeout = '250ms'`);
      // Probe the unique connection/external-id index, including stored replay
      // rows. Clamp future occurrences at their persisted insertion time so a
      // duplicate future event cannot become a fresh heartbeat on every replay.
      // Never aggregate the entire connection history on a hot path.
      await committed.execute(sql`
      update connections c set last_event_at = latest.at
      from (select max(least(occurred_at, created_at, now())) as at from activity_events
        where connection_id = ${connectionId}::uuid
          and external_id = any(${sql.param([...externalIds])}::text[])
        having count(*) > 0) latest
      where c.id = ${connectionId}::uuid
        and (c.last_event_at is null or c.last_event_at < latest.at - interval '1 minute')`);
    },
    () => {
      // Health is advisory. Its failure must not suppress routing/matching
      // dispatch after the successful ingest commit. Never log SQL or payloads.
      process.emitWarning(
        'Could not update connection event health after ingest; replay repairs it.',
        {
          code: 'OCMGR_CONNECTION_HEALTH',
        },
      );
    },
  );
  await tx.execute(sql`select set_config('app.defer_connection_health', ${connectionId}, true)`);
}
