import { createHash } from 'node:crypto';
import { type MergedSegmentChange, schema, type TenantTx } from '@ocmgr/db';
import {
  EVENT_INSERT_ROWS,
  eventProfile,
  eventsIncludePersonalData,
  parsePayload,
  SPEC_VERSION,
  withEventFilters,
} from '@ocmgr/events';
import { and, eq, gt, inArray, type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedGuard } from './erasedGuard.js';

const { memberProfiles, outboundEvents, segmentMemberships, segments } = schema;

/** One interval, not just a member: a later departure must have a new identity. */
function clearingEventId(workspaceId: string, membershipId: string, topic: string): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['ocmgr.segment-clearing.v1', workspaceId, membershipId, topic]))
    .digest()
    .subarray(0, 16);
  // UUIDv8: a namespaced application-defined identity, with the RFC variant.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Of the memberships that ended at that instant, those that the clearing ended.
 * One that the old filter ended in the same transaction is announced already,
 * and names an earlier version of the definition.
 */
export const clearingVersion = (segmentId: string, at: Date): SQL =>
  sql`select (left_reason->>'definition_version')::int as version from segment_memberships
    where segment_id = ${segmentId}::uuid and left_at = ${at}::timestamptz and kind = 'filter'
      and left_reason->>'by' is distinct from 'merged'
    order by (left_reason->>'definition_version')::int desc nulls last limit 1`;

export const clearedSql = (version: number | null): SQL =>
  sql`${segmentMemberships.leftReason}->>'by' is distinct from 'merged' and
    (${segmentMemberships.leftReason}->>'definition_version')::int
      ${version === null ? sql`is null` : sql`= ${version}::int`}`;

/**
 * Shared by the targeted merge path and the clearing sweep. Both callers hold
 * the segment row lock. The existing event PK is the consumption marker: both
 * topic rows commit/roll back together and neither a sweep nor a retry rewrites
 * their original payload (including the privacy decision made when recorded).
 */
export async function recordClearingDepartures(
  tx: TenantTx,
  segment: { id: string; name: string },
  departed: readonly { id: string; memberId: string }[],
  at: Date,
): Promise<number> {
  let recorded = 0;
  if (departed.length === 0) return recorded;
  const erased = await erasedGuard(
    tx,
    departed.map((r) => r.memberId),
    'drop',
  );
  const live = departed.filter((r) => !erased.has(r.memberId));
  if (!live.length) return recorded;
  const [context] = await withEventFilters(tx, [
    { topic: 'segment.member_left', data: { segment_id: segment.id } },
  ]);
  const personal = await eventsIncludePersonalData(tx);
  for (const page of chunk(live, EVENT_INSERT_ROWS)) {
    const profiles = new Map(
      (
        await tx
          .select({ memberId: memberProfiles.memberId, attrs: memberProfiles.attrs })
          .from(memberProfiles)
          .where(inArray(memberProfiles.memberId, [...new Set(page.map((r) => r.memberId))]))
      ).map((r) => [r.memberId, eventProfile(r.attrs, personal)]),
    );
    const rows = page.flatMap((row) => {
      const profile = profiles.get(row.memberId);
      return [
        {
          topic: 'segment.member_left',
          data: {
            segment_filter: context?.data.segment_filter,
            segment_id: segment.id,
            segment_name: segment.name,
            member_id: row.memberId,
            kind: 'filter',
          },
        },
        {
          topic: 'member.updated',
          data: {
            member_id: row.memberId,
            changed: ['segments'],
            ...(profile === undefined ? {} : { profile }),
          },
        },
      ].map(({ topic, data }) => {
        const id = clearingEventId(tx.workspaceId, row.id, topic);
        return {
          id,
          topic,
          occurredAt: at,
          payload: parsePayload(topic, {
            ...data,
            specversion: SPEC_VERSION,
            event_id: id,
            workspace_id: tx.workspaceId,
            occurred_at: at.toISOString(),
          }),
        };
      });
    });
    for (const batch of chunk(rows, EVENT_INSERT_ROWS)) {
      const inserted = await tx
        .insert(outboundEvents)
        .values(batch)
        .onConflictDoNothing({ target: outboundEvents.id })
        .returning({ topic: outboundEvents.topic });
      recorded += inserted.filter((r) => r.topic === 'segment.member_left').length;
    }
  }
  return recorded;
}

/**
 * Pay only the pending departures of members this merge is about to announce.
 * Leave the segment's mark intact: the other members still belong to the sweep.
 * Every query/result page is bounded by the affected members, never the whole
 * clearing backlog. The sweep uses the same stable IDs, so it cannot later put
 * an already re-entered survivor back outside the segment.
 */
export async function recordPendingMergeDepartures(
  tx: TenantTx,
  changes: readonly MergedSegmentChange[],
): Promise<void> {
  const bySegment = new Map<string, Set<string>>();
  for (const change of changes) {
    const members = bySegment.get(change.segmentId) ?? new Set<string>();
    members.add(change.memberId);
    bySegment.set(change.segmentId, members);
  }
  for (const segmentId of [...bySegment.keys()].sort()) {
    const [segment] = (
      await tx.execute<{ id: string; name: string; at: Date | string }>(sql`
      select id, name, announce_left_at as at from ${segments}
      where id = ${segmentId}::uuid and announce_left_at is not null
      for update
    `)
    ).rows;
    if (!segment) continue;
    const at = segment.at instanceof Date ? segment.at : new Date(segment.at);
    const [clearing] = (
      await tx.execute<{ version: number | null }>(clearingVersion(segmentId, at))
    ).rows;
    if (!clearing) continue;
    for (const ids of chunk([...(bySegment.get(segmentId) ?? [])])) {
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const page = await tx
          .select({ id: segmentMemberships.id, memberId: segmentMemberships.memberId })
          .from(segmentMemberships)
          .where(
            and(
              eq(segmentMemberships.segmentId, segmentId),
              eq(segmentMemberships.leftAt, at),
              eq(segmentMemberships.kind, 'filter'),
              clearedSql(clearing.version),
              inArray(segmentMemberships.memberId, ids),
              gt(segmentMemberships.id, after),
            ),
          )
          .orderBy(segmentMemberships.id)
          .limit(EVENT_INSERT_ROWS);
        if (page.length === 0) break;
        await recordClearingDepartures(tx, segment, page, at);
        after = page[page.length - 1]?.id as string;
      }
    }
  }
}
