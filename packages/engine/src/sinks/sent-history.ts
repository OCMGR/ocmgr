import type { TenantTx } from '@ocmgr/db';
import type { SinkSubjectKind } from '@ocmgr/pieces-host';
import { and, desc, eq } from 'drizzle-orm';
import { erasedGuard } from '../erasedGuard.js';
import { sinkDeliveries } from './shared.js';

/** The erasure audit commits before the event is published. Fence on that fact. */
export async function memberWasErased(tx: TenantTx, memberId: string): Promise<boolean> {
  return (await erasedGuard(tx, [memberId], 'drop')).has(memberId);
}

/**
 * What we last told the far side about this member, for `when: changed`.
 *
 * Public-class properties only — `sink_deliveries.sent_fields` records nothing
 * the personal-data gate governs, because a delivery log holding every property
 * we ever sent would be a second copy of the community's contact details with no
 * erasure path through it. A `changed` field whose source is personal therefore
 * behaves as `present`: it sends. That is the safe direction rather than the
 * quiet one, and it is the trade the column's own comment records.
 */
export async function lastSentProperties(
  tx: TenantTx,
  sinkId: string,
  subject: { kind: SinkSubjectKind; id: string },
): Promise<Record<string, unknown> | undefined> {
  if (subject.id === '') return undefined;
  const [row] = await tx
    .select({ sentFields: sinkDeliveries.sentFields })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, sinkId),
        subject.kind === 'organisation'
          ? eq(sinkDeliveries.organisationId, subject.id)
          : eq(sinkDeliveries.memberId, subject.id),
        eq(sinkDeliveries.status, 'sent'),
      ),
    )
    .orderBy(desc(sinkDeliveries.sequence))
    .limit(1);
  return row?.sentFields;
}
