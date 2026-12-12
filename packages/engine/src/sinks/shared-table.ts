/**
 * A warehouse connection that would write members and organisations to one
 * table, handled where it hurts and nowhere else.
 *
 * The organisation rows are the ones that land wrongly, so an organisation
 * delivery is held on it ({@link SINK_SHARED_TABLE_ERROR}) and a members sink
 * is never refused for it. A `connection update` that would newly put both
 * subjects in one table is refused at the call, and any change to the
 * connection's configuration releases what was held, to be checked again.
 */
import type { TenantTx } from '@ocmgr/db';
import {
  SharedWarehouseTableError,
  type SinkMapping,
  sinkMappingById,
  validateWarehouseSinkConfig,
} from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { sinkSubjectsOnConnection } from './configuration.js';
import { connections, SINK_SHARED_TABLE_ERROR, sinkDeliveries, sinks } from './shared.js';

/** The shared-table refusal for `config`, or `undefined` when there is none. */
function refusal(
  piece: string,
  config: Record<string, unknown>,
  connectionId: string,
  subjects: Parameters<typeof validateWarehouseSinkConfig>[3],
): SharedWarehouseTableError | undefined {
  try {
    validateWarehouseSinkConfig(piece, config, connectionId, subjects);
    return undefined;
  } catch (error) {
    if (error instanceof SharedWarehouseTableError) return error;
    // Anything else about the connection is `sink verify`'s to report.
    return undefined;
  }
}

/**
 * Whether an organisation sink's connection would still send its rows into the
 * members table, read under a share lock on the connection: a `connection
 * update` that split the table after the caller loaded it has committed and
 * released its holds already (so this sees the new configuration), and one
 * still running waits, then releases what is held here.
 */
export async function sharedTableStillRefused(
  tx: TenantTx,
  sinkId: string,
  catalogue: (id: string) => SinkMapping = sinkMappingById,
): Promise<boolean> {
  const [sink] = await tx
    .select({ connectionId: sinks.connectionId, mapping: sinks.mapping, subject: sinks.subject })
    .from(sinks)
    .where(eq(sinks.id, sinkId));
  if (sink === undefined || sink.subject === 'member') return false;
  const [connection] = await tx
    .select({ config: connections.config })
    .from(connections)
    .where(eq(connections.id, sink.connectionId))
    .for('share');
  if (connection === undefined) return false;
  return (
    refusal(
      catalogue(sink.mapping).sink.piece,
      connection.config,
      sink.connectionId,
      await sinkSubjectsOnConnection(tx, sink.connectionId, sink.subject),
    ) !== undefined
  );
}

/**
 * Refuse a configuration change that would newly send a members sink's and an
 * organisation sink's rows to one table: removing `organisations_table`, or
 * pointing it (or `table`) at the other. A connection already in that state is
 * not made worse by an unrelated edit, so only a change that breaks it is
 * refused, with the same repair `sink verify` names.
 */
export async function assertConnectionKeepsTablesApart(
  tx: TenantTx,
  connectionId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Promise<void> {
  const rows = await tx
    .select({ mapping: sinks.mapping })
    .from(sinks)
    .where(and(eq(sinks.connectionId, connectionId), isNull(sinks.deletedAt)));
  const subjects = await sinkSubjectsOnConnection(tx, connectionId, 'member');
  if (rows.length === 0 || (!subjects.includes('organisation') && !subjects.includes('activity')))
    return;
  let piece: string;
  try {
    // One connection kind per package: every sink on it names the same piece.
    piece = sinkMappingById(rows[0]?.mapping as string).sink.piece;
  } catch {
    return;
  }
  const now = refusal(piece, after, connectionId, subjects);
  if (now !== undefined && refusal(piece, before, connectionId, subjects) === undefined) throw now;
}

/**
 * Hand back every organisation delivery held for a shared table on this
 * connection, in the transaction that changed its configuration. Each is
 * checked again when it is next delivered, and held again if the change did
 * not split the table.
 */
export async function releaseSharedTableHolds(
  tx: TenantTx,
  connectionId: string,
  now: Date = new Date(),
): Promise<number> {
  const owned = tx.select({ id: sinks.id }).from(sinks).where(eq(sinks.connectionId, connectionId));
  const released = await tx
    .update(sinkDeliveries)
    .set({ nextAttemptAt: null, lastError: null, updatedAt: now })
    .where(
      and(
        inArray(sinkDeliveries.sinkId, owned),
        eq(sinkDeliveries.status, 'pending'),
        eq(sinkDeliveries.lastError, SINK_SHARED_TABLE_ERROR),
      ),
    )
    .returning({ id: sinkDeliveries.id });
  return released.length;
}
