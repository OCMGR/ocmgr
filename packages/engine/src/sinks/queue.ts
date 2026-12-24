/** Durable delivery rows, shared by event selection and graph-change cleanup. */
import type { TenantTx } from '@ocmgr/db';
import type { SinkSubjectKind } from '@ocmgr/pieces-host';
import { chunk } from '../chunk.js';
import { scrubPersonalOrganisationReceipts } from './organisation-history.js';
import { type DeliveryRow, type SinkActionName, sinkDeliveries } from './shared.js';

export interface EnqueuedSinkDelivery {
  deliveryId: string;
  sinkId: string;
  /**
   * The subject's kind and id, whichever of the two it is.
   *
   * `subjectId` is what the delivery job's group key is built from — two
   * changes to one subject must reach the far side in order, and two subjects
   * have no such relationship — so it is one field rather than a pair of
   * optional ones every caller has to coalesce.
   */
  subjectKind: SinkSubjectKind;
  subjectId: string;
  /** The same id again when the subject is a member, and absent otherwise. */
  memberId?: string;
  activityId?: string;
  farId?: string;
  usageBackfill?: boolean;
  analyticsEvent?: NonNullable<DeliveryRow['analyticsEvent']>;
  /** The same id again when the subject is an organisation. */
  organisationId?: string;
  action: SinkActionName;
}

export type PendingSinkDelivery = Omit<EnqueuedSinkDelivery, 'deliveryId'> & {
  eventId: string;
  activityRefresh?: boolean;
  s3Cleanup?: NonNullable<DeliveryRow['s3Cleanup']>;
};

export async function insertSinkDeliveries(
  tx: TenantTx,
  pending: readonly PendingSinkDelivery[],
): Promise<EnqueuedSinkDelivery[]> {
  if (pending.length === 0) return [];
  // FK checks take member KEY SHARE locks in insertion order. Match the
  // matcher's UUID-ordered FOR UPDATE locks without weakening its label fence.
  // Stable sorting keeps each subject's bigserial sequence order (including
  // organisation rows, whose memberId is absent). Return jobs in input order.
  const ordered = [...pending].sort((a, b) => {
    const left = a.memberId?.toLowerCase() ?? '';
    const right = b.memberId?.toLowerCase() ?? '';
    return left < right ? -1 : left > right ? 1 : 0;
  });
  // Chunk only after sorting the whole page. Fan-out can exceed the bind limit.
  const created = [];
  for (const batch of chunk(ordered)) created.push(...(await insertBatch(tx, batch)));
  const deliveryKey = (sinkId: string, eventId: string) =>
    `${sinkId.toLowerCase()}:${eventId.toLowerCase()}`;
  const ids = new Map(created.map((row) => [deliveryKey(row.sinkId, row.eventId), row]));
  const out: EnqueuedSinkDelivery[] = [];
  for (const { eventId, s3Cleanup: _cleanup, activityRefresh: _refresh, ...row } of pending) {
    const key = deliveryKey(row.sinkId, eventId);
    const inserted = ids.get(key);
    if (inserted === undefined) continue;
    const deliveryId = inserted.id;
    if (row.action === 'dissolve' && row.organisationId)
      await scrubPersonalOrganisationReceipts(
        tx,
        row.sinkId,
        row.organisationId,
        inserted.sequence,
      );
    out.push({ ...row, deliveryId });
    // RETURNING order is unspecified; a repeated conflict key still emits only
    // the first successful delivery.
    ids.delete(key);
  }
  return out;
}

function insertBatch(tx: TenantTx, batch: PendingSinkDelivery[]) {
  return tx
    .insert(sinkDeliveries)
    .values(
      batch.map(
        ({
          sinkId,
          eventId,
          subjectKind,
          memberId,
          organisationId,
          action,
          activityId,
          farId,
          activityRefresh,
          usageBackfill = false,
          analyticsEvent,
          s3Cleanup,
        }) => ({
          sinkId,
          eventId,
          subjectKind,
          memberId,
          organisationId,
          action,
          activityId,
          farId,
          activityRefresh,
          usageBackfill,
          analyticsEvent,
          s3Cleanup,
          requestProtocol: 0 as const,
        }),
      ),
    )
    .onConflictDoNothing()
    .returning({
      id: sinkDeliveries.id,
      sequence: sinkDeliveries.sequence,
      sinkId: sinkDeliveries.sinkId,
      eventId: sinkDeliveries.eventId,
    });
}
