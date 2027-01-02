import { schema, scopeOverlapsWhere, type TenantTx } from '@ocmgr/db';
import { AnalyticsSinkConfig } from '@ocmgr/pieces-host';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { sinkSelects } from './configuration.js';
import { possibleSinkCopy } from './copy-evidence.js';
import { sinkHasCopy } from './delivery.js';
import { memberCopyIds, rewriteOtherCopy } from './member-copies.js';
import {
  type EnqueuedSinkDelivery,
  insertSinkDeliveries,
  type PendingSinkDelivery,
} from './queue.js';
import type { SinkEventInput } from './selection.js';
import { deterministicId, SinkFilter, type SinkRow } from './shared.js';
import { strippedWorkflowEvent } from './workflow-events.js';

/**
 * Has this member gone out under an address that is not theirs any more? Then it
 * can be the erased person's. A product's own user ID is nobody's typed fact.
 */
async function sentUnderLostAddress(tx: TenantTx, sinkId: string, memberId: string) {
  const { rows } = await tx.execute(sql`select 1 from sink_deliveries d
    where d.sink_id = ${sinkId}::uuid and d.member_id = ${memberId}::uuid and d.far_id like '%@%'
      and not exists (select 1 from observations o join identities i on i.id = o.identity_id
        where i.member_id = ${memberId}::uuid and o.field = 'email' and o.redacted_at is null
          and lower(o.value) = lower(d.far_id)) limit 1`);
  return rows.length > 0;
}

/** Analytics shares the same receipts, leases and per-member delivery order. */
export async function enqueueAnalyticsEvent(
  tx: TenantTx,
  sink: SinkRow,
  event: SinkEventInput,
  insert = insertSinkDeliveries,
): Promise<EnqueuedSinkDelivery[]> {
  const config = AnalyticsSinkConfig.parse(sink.config);
  const cleanup = event.topic === 'member.redacted' || event.topic === 'organisation.dissolved';
  if (!cleanup && (!sink.enabled || sink.deletedAt || !sink.topics.includes(event.topic)))
    return [];
  const base = {
    sinkId: sink.id,
    eventId: event.eventId,
    action: 'upsert' as const,
    usageBackfill: false,
  };
  if (event.topic.startsWith('organisation.')) {
    const id = event.payload.organisation_id;
    if (typeof id !== 'string') return [];
    if (cleanup) {
      if (!(await sinkHasCopy(tx, sink.id, 'organisation', id))) return [];
    } else {
      if (!config.groups) return [];
      // Groups only for organisations with selected community members.
      const selected = await tx
        .select({ id: schema.organisationMembers.memberId })
        .from(schema.organisationMembers)
        .where(eq(schema.organisationMembers.organisationId, id));
      let match = false;
      for (const member of selected)
        if (await sinkSelects(tx, SinkFilter.parse(sink.filter), member.id)) {
          match = true;
          break;
        }
      if (!match && !(await sinkHasCopy(tx, sink.id, 'organisation', id))) return [];
    }
    return insert(tx, [
      {
        ...base,
        subjectKind: 'organisation',
        subjectId: id,
        organisationId: id,
        action: cleanup ? 'dissolve' : 'upsert',
      },
    ]);
  }
  const id = event.payload.member_id;
  if (typeof id !== 'string') return [];
  if (event.topic === 'member.redacted') {
    const copies = await memberCopyIds(
      tx,
      [id],
      Array.isArray(event.payload.identity_ids)
        ? (event.payload.identity_ids as string[])
        : undefined,
      event.eventId,
    );
    const { own } = copies;
    const out: EnqueuedSinkDelivery[] = [];
    // Even an unattempted test contains personal data. Preserve copy evidence
    // (including timestamps and sent fields) until the separate check below.
    await tx.execute(sql`update sink_deliveries set analytics_event = analytics_event - '{caseId,result}'::text[]
      where sink_id = ${sink.id}::uuid and member_id = any(${sql.param(own.memberIds)}::uuid[])
        and analytics_event ?| '{caseId,result}'::text[]`);
    await tx.execute(sql`update sink_deliveries d set analytics_event =
        ${strippedWorkflowEvent}, sent_fields='{}'
      where sink_id=${sink.id}::uuid and analytics_event ? 'workflow'
        and member_id=any(${sql.param(own.memberIds)}::uuid[])
        and ${scopeOverlapsWhere(own, sql`d.member_id`, sql`d.created_at`, sql`coalesce(d.sent_at,d.updated_at)`)}`);
    // A delivery that never went out keeps no user ID. Up to 0.12, one that had
    // waited did, and that can be the erased person's address.
    await tx.execute(sql`update sink_deliveries set far_id = null
      where sink_id = ${sink.id}::uuid and member_id = any(${sql.param(copies.all.memberIds)}::uuid[])
        and far_id is not null and action <> 'redact' and status = 'pending' and not ${possibleSinkCopy()}`);
    for (const memberId of copies.all.memberIds) {
      const theirs = await sinkHasCopy(tx, sink.id, 'member', memberId, own);
      if (!theirs && !(await sinkHasCopy(tx, sink.id, 'member', memberId, copies.all))) continue;
      /*
       * A deletion at the vendor takes the user and their whole history, and
       * the ID can never be sent again. That is owed when the person's own
       * activity went out under it. A member who only carried a fact somebody
       * typed about them is someone else: their name there is cleared, and
       * their record written again. The ID itself can be that fact when it is
       * an address, so its deletion is queued as usual and waits for an owner
       * to confirm it. Decided from the IDs that were sent: the sink's user
       * key can change before the delivery and after it. A tag or a segment is
       * never an ID, so a member with no more than that is only cleared.
       */
      const clear =
        !theirs &&
        !(
          (await sinkHasCopy(tx, sink.id, 'member', memberId, copies.facts)) &&
          (await sentUnderLostAddress(tx, sink.id, memberId))
        );
      await tx
        .update(schema.sinkDeliveries)
        .set({ sentFields: {} })
        .where(
          sql`${schema.sinkDeliveries.sinkId} = ${sink.id}::uuid and ${schema.sinkDeliveries.memberId} = ${memberId}::uuid`,
        );
      out.push(
        ...(await insert(tx, [
          {
            ...base,
            eventId: deterministicId('analytics-redact', event.eventId, memberId),
            subjectKind: 'member',
            subjectId: memberId,
            memberId,
            action: clear ? 'dissolve' : 'redact',
          },
        ])),
      );
      if (clear)
        out.push(...(await rewriteOtherCopy(tx, sink, event.eventId, memberId, own, insert)));
    }
    return out;
  }
  if (event.topic === 'member.merged') {
    const losers = Array.isArray(event.payload.merged_member_ids)
      ? event.payload.merged_member_ids
      : [];
    const rows: PendingSinkDelivery[] = [];
    for (const loser of losers)
      if (typeof loser === 'string' && (await sinkHasCopy(tx, sink.id, 'member', loser)))
        rows.push({
          ...base,
          eventId: deterministicId('analytics-merge', event.eventId, loser),
          subjectKind: 'member',
          subjectId: loser,
          memberId: loser,
          action: 'merge',
        });
    return insert(tx, rows);
  }
  // Activity belongs to the current member, which can differ from its log
  // payload after matching. Never revive a losing ID from an old event body.
  let memberId = id;
  let activityEvent: PendingSinkDelivery['analyticsEvent'];
  const activityId = event.payload.activity_id;
  if (event.topic === 'activity.created') {
    if (typeof activityId !== 'string') return [];
    const activity = (
      await tx
        .select({
          memberId: schema.identities.memberId,
          occurredAt: schema.activityEvents.occurredAt,
        })
        .from(schema.activityEvents)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.activityEvents.identityId))
        .where(eq(schema.activityEvents.id, activityId))
    )[0];
    if (!activity) return [];
    memberId = activity.memberId;
    // Mixpanel includes the event name in its deduplication key. Pin only
    // the format, never the source payload or mutable privacy settings.
    if (config.event_format === 'descriptive')
      activityEvent = {
        type: 'activity',
        time: activity.occurredAt.getTime(),
        format: 'descriptive',
      };
  }
  // A segment departure must clear ocmgr_segments even after leaving the very
  // segment the sink selects, if that sink already holds this person.
  const filter = SinkFilter.parse(sink.filter);
  const selected = await sinkSelects(tx, filter, memberId);
  if (
    !selected &&
    !(
      event.topic === 'segment.member_left' &&
      filter.segmentId &&
      typeof event.payload.segment_id === 'string' &&
      event.payload.segment_id.toLowerCase() === filter.segmentId.toLowerCase() &&
      (await sinkHasCopy(tx, sink.id, 'member', memberId))
    )
  )
    return [];
  const identify: PendingSinkDelivery = {
    ...base,
    subjectKind: 'member',
    subjectId: memberId,
    memberId,
  };
  if (event.topic === 'activity.created' && typeof activityId === 'string') {
    const [identified] = await tx
      .select({ id: schema.sinkDeliveries.id })
      .from(schema.sinkDeliveries)
      .where(
        and(
          eq(schema.sinkDeliveries.sinkId, sink.id),
          eq(schema.sinkDeliveries.memberId, memberId),
          eq(schema.sinkDeliveries.status, 'sent'),
          eq(schema.sinkDeliveries.action, 'upsert'),
          isNull(schema.sinkDeliveries.activityId),
          isNull(schema.sinkDeliveries.analyticsEvent),
        ),
      )
      .limit(1);
    return insert(tx, [
      ...(identified
        ? []
        : [{ ...identify, eventId: deterministicId('analytics-identify', sink.id, activityId) }]),
      {
        ...identify,
        eventId: deterministicId('analytics-activity', sink.id, activityId),
        subjectKind: 'activity',
        activityId,
        ...(activityEvent ? { analyticsEvent: activityEvent } : {}),
      },
    ]);
  }
  const rows = [identify];
  if (config.segment_events && event.topic.startsWith('segment.'))
    rows.push({
      ...identify,
      eventId: deterministicId('analytics-segment', event.eventId),
      analyticsEvent: {
        ...(config.event_format === 'descriptive' ? { format: 'descriptive' as const } : {}),
        type:
          event.topic === 'segment.member_entered'
            ? 'Community: Segment entered'
            : 'Community: Segment left',
        time:
          typeof event.payload.occurred_at === 'string'
            ? Date.parse(event.payload.occurred_at)
            : Date.now(),
        ...(typeof event.payload.segment_id === 'string'
          ? { segmentId: event.payload.segment_id }
          : {}),
      },
    });
  return insert(tx, rows);
}
