import { scopeOverlapsWhere, type TenantDb } from '@ocmgr/db';
import type { SinkInvocation, SinkOutcome } from '@ocmgr/pieces-host';
import { and, asc, eq, gt, lt, or, type SQL, sql } from 'drizzle-orm';
import { erasedGuard } from '../erasedGuard.js';
import { possibleSinkCopy } from './copy-evidence.js';
import { type DeliveryRow, sinkDeliveries as d, iso } from './shared.js';

const PAGE_SIZE = 32;
const more: SinkOutcome = {
  status: 'retry',
  reason: 'Continuing erasure of earlier S3 objects',
  seconds: 1,
  paced: true,
};

/**
 * The delivery ID and its original UTC day address exactly one Datum object.
 * Reuse the reviewed upload action, never a bucket listing or a prefix delete.
 * Keep the original version and sequence so a historical rewrite cannot win
 * over the actual tombstone or a later legitimate update after a split.
 */
export async function scrubS3History(
  db: TenantDb,
  workspaceId: string,
  row: DeliveryRow,
  invocation: SinkInvocation,
  send: (input: SinkInvocation) => Promise<SinkOutcome>,
  deadline: number,
  owner: SQL | undefined,
): Promise<SinkOutcome | 'superseded' | undefined> {
  const progress = row.s3Cleanup ?? { through: 0 };
  const memberId = row.memberId;
  const activity = invocation.sink.subject === 'activity' ? row.farId : null;
  const organisation = row.organisationId;
  const fields = invocation.tokens.fields as Record<string, unknown>;
  // Match the subject validated and rendered by the delivery claim. In
  // particular the activity tombstone's own activity_id is null.
  const subject = activity
    ? or(eq(d.activityId, activity), and(eq(d.action, 'redact'), eq(d.farId, activity)))
    : organisation
      ? eq(d.organisationId, organisation)
      : memberId && invocation.sink.subject !== 'activity'
        ? eq(d.memberId, memberId)
        : undefined;
  if (!subject || !owner || !invocation.delivery)
    throw new Error('Missing S3 erasure subject or lease');
  const windows = progress.windows;
  const history = await db.tenant(workspaceId, async (tx) => {
    const copies = await tx
      .select({ id: d.id, createdAt: d.createdAt, sequence: d.sequence, eventId: d.eventId })
      .from(d)
      .where(
        and(
          eq(d.sinkId, row.sinkId),
          subject,
          activity ? undefined : eq(d.action, 'upsert'),
          gt(d.sequence, progress.through),
          lt(d.sequence, row.sequence),
          possibleSinkCopy(),
          windows && memberId
            ? scopeOverlapsWhere(
                {
                  windows: windows.map(({ from, to }) => ({
                    memberId,
                    from: from ? new Date(from) : null,
                    to: to ? new Date(to) : null,
                  })),
                },
                sql`${d.memberId}`,
                sql`${d.createdAt}`,
                sql`coalesce(${d.sentAt}, ${d.updatedAt})`,
              )
            : undefined,
        ),
      )
      .orderBy(asc(d.sequence))
      .limit(PAGE_SIZE + 1);
    // Pre-upgrade pending redactions lack a saved window. Do not blank
    // another person's history under a shared key on a guess.
    if (
      copies.length &&
      memberId &&
      !activity &&
      !windows &&
      !(await erasedGuard(tx, [memberId], 'drop')).has(memberId)
    )
      return null;
    return copies;
  });
  if (!history)
    return {
      status: 'skipped',
      repairable: true,
      code: 409,
      localIssue: 's3_history',
      reason:
        'Review historical S3 objects for this shared member ID. The original erasure predates membership window tracking.',
    };
  for (const copy of history.slice(0, PAGE_SIZE)) {
    if (Date.now() >= deadline) return more;
    const result = await send({
      ...invocation,
      delivery: {
        ...invocation.delivery,
        id: copy.id,
        sequence: copy.sequence,
        createdAt: iso(copy.createdAt),
      },
      tokens: { ...invocation.tokens, fields: { ...fields, version: copy.eventId } },
    });
    if (result.status !== 'ok') return result;
    // A lost response or a crash before this CAS repeats the same safe PUT.
    const saved = await db.tenant(workspaceId, (tx) =>
      tx
        .update(d)
        .set({ s3Cleanup: { ...progress, through: copy.sequence } })
        .where(owner)
        .returning({ id: d.id }),
    );
    if (!saved.length) return 'superseded';
  }
  return history.length > PAGE_SIZE ? more : undefined;
}
