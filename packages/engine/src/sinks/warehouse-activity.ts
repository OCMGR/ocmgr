/** Warehouse activity rows reuse delivery leases and receipts, never analytics identity APIs. */

import { preciseIsoTimestamp } from '@ocmgr/core';
import { schema, scopeOverlaps, scopeOverlapsWhere, type TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import {
  AnalyticsSinkConfig,
  redactWarehouseActivityFields,
  WarehouseActivityConfig,
} from '@ocmgr/pieces-host';
import { and, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import { VOCABULARY_ACTIVITY_TYPES } from '../activity-types.js';
import { notErasedActivitySql } from '../erasedGuard.js';
import { activityOrganisationIds } from '../sinks-render.js';
import { audience, rearmDeliveries } from './activity-backfill.js';
import {
  analyticsActivityEvent,
  analyticsEventName,
  analyticsMemberEligible,
} from './analytics-render.js';
import type { BackfillSinkPageResult } from './backfill.js';
import { sinkSelects } from './configuration.js';
import { possibleSinkCopy } from './copy-evidence.js';
import {
  type EnqueuedSinkDelivery,
  insertSinkDeliveries,
  type PendingSinkDelivery,
} from './queue.js';
import type { LoadedSink } from './runtime.js';
import type { SinkEventInput } from './selection.js';
import { type DeliveryRow, deterministicId, SinkFilter, type SinkRow } from './shared.js';
import { warehouseErasureScope } from './warehouse-erasure-scope.js';
import { type WorkflowPosition, workflowPage, workflowTypes } from './workflow-events.js';

// The four reviewed warehouse mappings also publish this namespaced sample.
const structuralTypes = new Set([
  ...VOCABULARY_ACTIVITY_TYPES,
  ...workflowTypes,
  'github.issue_opened',
  'redacted',
]);
const structuralType = (type: string) => (structuralTypes.has(type) ? type : 'redacted');

export function warehouseActivityRow(
  input: Parameters<typeof analyticsActivityEvent>[0] & { version: string; redacted?: boolean },
): Record<string, unknown> {
  const type = input.redacted ? structuralType(input.type) : input.type;
  const event = analyticsActivityEvent({ ...input, type });
  const row = {
    activity_id: input.activityId,
    member_id: input.memberId,
    version: input.version,
    occurred_at:
      typeof input.occurredAt === 'string'
        ? preciseIsoTimestamp(input.occurredAt)
        : input.occurredAt.toISOString(),
    type,
    event_name: event.name,
    source: input.source,
    connection_id: input.connectionId,
    container: event.properties?.container ?? null,
    ref: event.properties?.ref ?? null,
    url: event.properties?.url ?? null,
    title: event.properties?.title ?? null,
    tags: input.tags,
    organisation_ids: input.groups ?? [],
    redacted: false,
  };
  return input.redacted ? redactWarehouseActivityFields(row) : row;
}
export async function warehouseActivityProperties(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  row: DeliveryRow,
): Promise<{ properties: Record<string, unknown>; reason?: string }> {
  // Preserve uniqueness on (sink,activity_id): tombstones use a separate
  // redact receipt, with far_id holding that activity's stable destination key.
  // S3 needs the original delivery address as well as the new tombstone key.
  const id = row.activityId ?? row.farId;
  if (!id || !row.memberId) return { properties: {}, reason: 'No activity key on delivery' };
  if (row.analyticsEvent?.workflow) {
    const event = row.analyticsEvent;
    const redact = row.action === 'redact';
    if (
      !redact &&
      ((!event.runId && !event.actionId) ||
        loaded.sink.config.workflow_events !== true ||
        !(await analyticsMemberEligible(tx, row.memberId)) ||
        !(await sinkSelects(tx, SinkFilter.parse(loaded.sink.filter), row.memberId)))
    )
      return {
        properties: {},
        reason: 'Workflow events are off or outside the selected community',
      };
    const type = structuralType(event.type);
    const properties = {
      activity_id: id,
      member_id: row.memberId,
      version: row.eventId,
      occurred_at: new Date(event.time).toISOString(),
      type,
      event_name: analyticsEventName(type),
      source: 'datum',
      connection_id: null,
      container: event.workflowName ?? null,
      ref: event.runId ?? event.actionId ?? null,
      url: null,
      title: null,
      tags: [],
      organisation_ids: redact ? [] : await activityOrganisationIds(tx, row.memberId),
      redacted: false,
    };
    return { properties: redact ? redactWarehouseActivityFields(properties) : properties };
  }
  const [a] = await tx
    .select({
      ...getTableColumns(schema.activityEvents),
      occurredAt: sql<string>`${schema.activityEvents.occurredAt}::text`,
    })
    .from(schema.activityEvents)
    .where(eq(schema.activityEvents.id, id));
  if (!a) return { properties: {}, reason: 'Activity no longer exists' };
  const redact = row.action === 'redact';
  const occurredAt = preciseIsoTimestamp(a.occurredAt);
  const time = new Date(occurredAt).getTime();
  const [actor] = await tx
    .select({ memberId: schema.identities.memberId, source: schema.identities.sourceKind })
    .from(schema.identities)
    .where(eq(schema.identities.id, a.identityId));
  if (!redact) {
    const guard = await notErasedActivitySql(tx);
    if (
      !actor ||
      !(await analyticsMemberEligible(tx, actor.memberId)) ||
      !(await sinkSelects(tx, SinkFilter.parse(loaded.sink.filter), actor.memberId)) ||
      !(
        await tx.execute(
          sql`select a.id from activity_events a join identities i on i.id = a.identity_id where a.id = ${id}::uuid and ${guard ?? sql`true`}`,
        )
      ).rows.length
    )
      return { properties: {}, reason: 'Activity is outside the selected community or erased' };
    if (actor.memberId !== row.memberId)
      return { properties: {}, reason: 'Activity owner changed before delivery' };
  }
  if (!redact) {
    // Only retain vocabulary entries in the receipt. A free-form activity
    // type can identify its author just as a title can.
    await tx
      .update(schema.sinkDeliveries)
      .set({ analyticsEvent: { type: structuralType(a.type), time } })
      .where(eq(schema.sinkDeliveries.id, row.id));
  }
  const tags = redact
    ? []
    : (
        await tx
          .select({ name: schema.tags.name })
          .from(schema.activityTags)
          .innerJoin(schema.tags, eq(schema.tags.id, schema.activityTags.tagId))
          .where(
            and(
              eq(schema.activityTags.activityEventId, id),
              isNull(schema.activityTags.removedAt),
              isNull(schema.tags.deletedAt),
            ),
          )
      ).map((t) => t.name);
  const groups = redact ? [] : await activityOrganisationIds(tx, row.memberId);
  return {
    properties: warehouseActivityRow({
      sinkId: loaded.sink.id,
      activityId: id,
      memberId: row.memberId,
      userId: row.memberId,
      type: redact ? (row.analyticsEvent?.type ?? a.type) : a.type,
      source: actor?.source ?? 'generic',
      connectionId: a.connectionId,
      // The receipt keeps milliseconds. Recover the source precision when it names
      // that millisecond, while retaining the time on a differing legacy receipt.
      occurredAt:
        redact && row.analyticsEvent && row.analyticsEvent.time !== time
          ? new Date(row.analyticsEvent.time)
          : occurredAt,
      ref: a.ref,
      payload: (a.payload ?? {}) as Record<string, unknown>,
      tags,
      groups,
      config: AnalyticsSinkConfig.parse({
        include_titles: WarehouseActivityConfig.parse(loaded.sink.config).include_titles,
      }),
      personal: !redact && (await eventsIncludePersonalData(tx)),
      version: row.eventId,
      redacted: redact,
    }),
  };
}

/** Remove source text from legacy activity and erasure receipts.
 * An attempted tombstone may have reached a consumer, so its correction needs
 * its own delivery sequence, including for append-only readers. */
export async function scrubWarehouseActivityTypes(
  tx: TenantTx,
  sinkId: string,
  activityIds: string[],
  insert = insertSinkDeliveries,
): Promise<EnqueuedSinkDelivery[]> {
  const changed = (
    await tx.execute<{
      action: string;
      status: string;
      attempted: boolean;
      member_id: string;
      far_id: string;
    }>(sql`
    update sink_deliveries set analytics_event = jsonb_build_object(
      'type', 'redacted', 'time', analytics_event->'time')
    where sink_id = ${sinkId}::uuid and analytics_event is not null
      and not (analytics_event->>'type' = any(${sql.param([...structuralTypes])}::text[]))
      and (activity_id = any(${sql.param(activityIds)}::uuid[]) or
        (action = 'redact' and far_id = any(${sql.param(activityIds)}::text[])))
    returning action, status, ${possibleSinkCopy()} as attempted, member_id, far_id`)
  ).rows;
  return insert(
    tx,
    changed
      .filter((r) => r.action === 'redact' && r.attempted && r.status !== 'skipped')
      .map((r) => ({
        sinkId,
        eventId: deterministicId('warehouse-activity-redact-type', sinkId, r.far_id),
        subjectKind: 'member',
        subjectId: r.member_id,
        memberId: r.member_id,
        farId: r.far_id,
        action: 'redact',
      })),
  );
}

/** Verify queued tombstones against the immutable erasure audit before sending:
 * a historical member ID alone does not prove the activity needs erasure.
 * The audit's copy list limits the membership walks to relevant erasures. */
export const UNRELATED_WAREHOUSE_ACTIVITY =
  'Activity was outside the erased account and its membership windows';

export async function warehouseActivityErasureOwed(
  tx: TenantTx,
  row: DeliveryRow,
  activityId: string,
): Promise<boolean> {
  const candidates = (
    await tx.execute<{
      subjects: { memberId: string; identityIds?: string[]; twinIdentityIds?: string[] };
      identity_id: string | null;
      member_id: string;
      created_at: Date | string;
      attempted_at: Date | string;
    }>(sql`
    select e.subjects, a.identity_id, d.member_id, d.created_at, coalesce(d.sent_at, d.updated_at) as attempted_at
    from sink_deliveries d left join activity_events a on a.id = d.activity_id
    join audit_events e on e.action = 'member.redacted' and (
      e.subjects->'identityIds' ? a.identity_id::text or e.subjects->'twinIdentityIds' ? a.identity_id::text
      or e.subjects->>'memberId' = d.member_id::text or e.after->'attribution'->'copies' ? d.member_id::text
      or not coalesce(e.after->'attribution' ? 'copies', false))
    where d.sink_id = ${row.sinkId}::uuid and d.action='upsert' and
      ${
        row.analyticsEvent?.workflow
          ? sql`d.event_id=${activityId}::uuid and d.analytics_event ? 'workflow'
              ${row.action === 'redact' ? sql`and ${possibleSinkCopy('d')}` : sql``}`
          : sql`d.activity_id = ${activityId}::uuid`
      }`)
  ).rows;
  for (const candidate of candidates) {
    const { subjects, identity_id, member_id, created_at, attempted_at } = candidate;
    const accounts = [...(subjects.identityIds ?? []), ...(subjects.twinIdentityIds ?? [])];
    if (identity_id && accounts.includes(identity_id)) return true;
    const scope = await warehouseErasureScope(
      tx,
      subjects.memberId,
      subjects.identityIds ? accounts : undefined,
    );
    if (
      (identity_id && scope.accounts.includes(identity_id)) ||
      scopeOverlaps(scope, member_id, new Date(created_at), new Date(attempted_at))
    )
      return true;
  }
  return false;
}

export async function enqueueWarehouseActivity(
  tx: TenantTx,
  sink: SinkRow,
  event: SinkEventInput,
  insert = insertSinkDeliveries,
): Promise<EnqueuedSinkDelivery[]> {
  if (event.topic === 'member.redacted' && typeof event.payload.member_id === 'string') {
    const scope = await warehouseErasureScope(
      tx,
      event.payload.member_id,
      Array.isArray(event.payload.identity_ids)
        ? (event.payload.identity_ids as string[])
        : undefined,
    );
    // The activity belongs to its account. Its organisation IDs additionally
    // describe the member who held that account when this copy was sent.
    const overlap = scopeOverlapsWhere(
      scope,
      sql`d.member_id`,
      sql`d.created_at`,
      sql`coalesce(d.sent_at, d.updated_at)`,
    );
    const out: EnqueuedSinkDelivery[] = [];
    // Synthetic activities have no activity FK. The original event UUID is
    // the warehouse key. Scrub unattempted events too, without changing the
    // timestamps or leases used to attribute an interrupted vendor write.
    const copies = await tx.execute<{
      event_id: string;
      member_id: string;
      analytics_event: { type: string; time: number };
      attempted: boolean;
    }>(sql`
      update sink_deliveries d set sent_fields='{}', analytics_event=jsonb_build_object(
        'workflow',true,'type',case when analytics_event->>'type'=any(${sql.param([...workflowTypes])}::text[])
          then analytics_event->>'type' else 'redacted' end,'time',analytics_event->'time')
      where d.sink_id=${sink.id}::uuid and d.action='upsert' and d.analytics_event ? 'workflow'
        and d.member_id=any(${sql.param([...new Set(scope.windows.map((w) => w.memberId))])}::uuid[])
        and ${overlap}
      returning d.event_id,d.member_id,d.analytics_event,${possibleSinkCopy('d')} as attempted`);
    out.push(
      ...(await insert(
        tx,
        copies.rows
          .filter((r) => r.attempted)
          .map((r) => ({
            sinkId: sink.id,
            eventId: deterministicId('warehouse-activity-redact', sink.id, r.event_id),
            subjectKind: 'member' as const,
            subjectId: r.member_id,
            memberId: r.member_id,
            farId: r.event_id,
            action: 'redact' as const,
            analyticsEvent: {
              workflow: true as const,
              type: structuralType(r.analytics_event.type),
              time: r.analytics_event.time,
            },
          })),
      )),
    );

    let after = 0;
    for (;;) {
      // Attempts count too: an interrupted HTTP call may already have committed.
      const rows = (
        await tx.execute<{
          activity_id: string;
          member_id: string;
          sequence: number;
          analytics_event: { type: string; time: number } | null;
          attempted: boolean;
        }>(sql`
        select d.activity_id, d.member_id, d.sequence, d.analytics_event,
            ${possibleSinkCopy('d')} as attempted from sink_deliveries d
        join activity_events a on a.id = d.activity_id
        where d.sink_id = ${sink.id}::uuid and d.action = 'upsert'
        and (${possibleSinkCopy('d')} or d.analytics_event is not null)
        and (a.identity_id = any(${sql.param(scope.accounts)}::uuid[]) or ${overlap}) and d.sequence > ${after}
        order by d.sequence limit 500`)
      ).rows;
      if (!rows.length) break;
      out.push(
        ...(await scrubWarehouseActivityTypes(
          tx,
          sink.id,
          rows.map((r) => r.activity_id),
          insert,
        )),
      );
      const attempted = rows.filter((r) => r.attempted);
      await tx
        .update(schema.sinkDeliveries)
        .set({ sentFields: {} })
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, sink.id),
            inArray(
              schema.sinkDeliveries.activityId,
              rows.map((r) => r.activity_id),
            ),
          ),
        );
      // A later erasure can owe a tombstone that the delivery-time guard
      // skipped as unrelated to an earlier erasure.
      const reopened = await tx
        .update(schema.sinkDeliveries)
        .set({
          status: 'pending',
          attempts: 0,
          lastError: null,
          nextAttemptAt: null,
          leasedUntil: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, sink.id),
            eq(schema.sinkDeliveries.action, 'redact'),
            eq(schema.sinkDeliveries.status, 'skipped'),
            eq(schema.sinkDeliveries.lastError, UNRELATED_WAREHOUSE_ACTIVITY),
            inArray(
              schema.sinkDeliveries.farId,
              rows.map((r) => r.activity_id),
            ),
          ),
        )
        .returning({
          deliveryId: schema.sinkDeliveries.id,
          memberId: schema.sinkDeliveries.memberId,
          farId: schema.sinkDeliveries.farId,
        });
      for (const r of reopened)
        if (r.memberId && r.farId)
          out.push({
            deliveryId: r.deliveryId,
            sinkId: sink.id,
            subjectKind: 'member',
            subjectId: r.memberId,
            memberId: r.memberId,
            farId: r.farId,
            action: 'redact',
          });
      out.push(
        ...(await insert(
          tx,
          attempted.map((r) => ({
            sinkId: sink.id,
            eventId: deterministicId('warehouse-activity-redact', sink.id, r.activity_id),
            subjectKind: 'member' as const,
            subjectId: r.member_id,
            memberId: r.member_id,
            farId: r.activity_id,
            ...(r.analytics_event
              ? {
                  analyticsEvent: {
                    type: structuralType(r.analytics_event.type),
                    time: r.analytics_event.time,
                  },
                }
              : {}),
            action: 'redact' as const,
          })),
        )),
      );
      after = rows.at(-1)?.sequence ?? after;
    }
    return out;
  }
  if (
    event.topic !== 'activity.created' ||
    !sink.enabled ||
    sink.deletedAt ||
    !sink.topics.includes(event.topic) ||
    typeof event.payload.activity_id !== 'string'
  )
    return [];
  const [a] = await tx
    .select({ memberId: schema.identities.memberId })
    .from(schema.activityEvents)
    .innerJoin(schema.identities, eq(schema.identities.id, schema.activityEvents.identityId))
    .where(eq(schema.activityEvents.id, event.payload.activity_id));
  if (
    !a ||
    !(await analyticsMemberEligible(tx, a.memberId)) ||
    !(await sinkSelects(tx, SinkFilter.parse(sink.filter), a.memberId))
  )
    return [];
  return insert(tx, [
    {
      sinkId: sink.id,
      eventId: event.eventId,
      subjectKind: 'activity',
      subjectId: a.memberId,
      memberId: a.memberId,
      activityId: event.payload.activity_id,
      action: 'upsert',
      usageBackfill: false,
    },
  ]);
}
export async function warehouseActivityBackfillPage(
  tx: TenantTx,
  sink: SinkRow,
  size: number,
  run: string,
  now: Date,
): Promise<BackfillSinkPageResult> {
  const base = {
    subjects: 0,
    enqueued: 0,
    deliveries: [],
    cursor: sink.backfillCursor,
    subject: 'activity' as const,
    done: false,
    run,
  };
  if (
    (
      await tx.execute(
        sql`select id from sink_deliveries where sink_id = ${sink.id}::uuid and usage_backfill and status = 'pending' limit 1`,
      )
    ).rows.length
  )
    return { ...base, waitSeconds: 30 };
  const pos = sink.backfillCursor
    ? (JSON.parse(sink.backfillCursor) as
        | { time: string; id: string; phase?: never }
        | WorkflowPosition)
    : null;
  const predicate = await audience(tx, sink);
  // Legacy cursors only have time and id. Finish that walk before changing source.
  if (pos?.phase) {
    const page =
      sink.config.workflow_events === true
        ? await workflowPage(
            tx,
            sink,
            pos,
            pos.phase === 'runs' ? Math.max(1, Math.floor(size / 4)) : size,
            predicate,
            run,
          )
        : { rows: [], rearm: [], next: undefined };
    const holders = new Map(page.rearm.map((r) => [r.id, r.member_id]));
    // Acquire both sets of FK locks in the matcher's member order.
    const members = [...holders.values(), ...page.rows.map((r) => r.subjectId)];
    if (members.length)
      await tx.execute(sql`select id from members where id = any(${sql.param(members)}::uuid[])
        order by id for key share`);
    const created = await insertSinkDeliveries(tx, page.rows);
    const rearmed = await rearmDeliveries(tx, sink.id, page.rearm, now, 'event_id');
    const deliveries = [
      ...created.map((d) => ({ id: d.deliveryId, subjectId: d.subjectId, memberId: d.subjectId })),
      ...rearmed.map((r) => {
        const memberId = holders.get(r.ref) as string;
        return { id: r.id, memberId, subjectId: memberId };
      }),
    ];
    const cursor = page.next ? JSON.stringify(page.next) : null;
    const done = !page.next;
    await tx
      .update(schema.sinks)
      .set({
        backfillCursor: cursor,
        ...(done ? { backfillCompletedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(schema.sinks.id, sink.id));
    return {
      ...base,
      subjects: deliveries.length,
      enqueued: deliveries.length,
      deliveries,
      cursor,
      done,
    };
  }
  const guard = await notErasedActivitySql(tx);
  const page = (
    await tx.execute<{ id: string; member_id: string; occurred_at: string }>(sql`
    select a.id, i.member_id, a.occurred_at::text from activity_events a join identities i on i.id = a.identity_id
    join members m on m.id = i.member_id left join member_profiles p on p.member_id = m.id
    where ${predicate} and ${guard ?? sql`true`} and a.created_at <= ${run}::timestamptz
    ${pos ? sql`and (a.occurred_at, a.id) > (${pos.time}::timestamptz, ${pos.id}::uuid)` : sql``}
    order by a.occurred_at, a.id limit ${size}`)
  ).rows;
  const rows: PendingSinkDelivery[] = page.map((a) => ({
    sinkId: sink.id,
    eventId: deterministicId('warehouse-activity', sink.id, a.id),
    subjectKind: 'activity',
    subjectId: a.member_id,
    memberId: a.member_id,
    activityId: a.id,
    action: 'upsert',
    usageBackfill: true,
  }));
  const created = await insertSinkDeliveries(tx, rows);
  // A skipped upsert would never go again under the unique key: re-arm it.
  const rearmed = await rearmDeliveries(tx, sink.id, page, now);
  const byActivity = new Map(created.map((d) => [d.activityId, d.deliveryId]));
  for (const row of rearmed) byActivity.set(row.ref, row.id);
  const deliveries = page.flatMap((a) => {
    const id = byActivity.get(a.id);
    return id ? [{ id, subjectId: a.member_id, memberId: a.member_id }] : [];
  });
  const last = page.at(-1);
  const cursor = last
    ? JSON.stringify({ id: last.id, time: last.occurred_at })
    : sink.config.workflow_events === true
      ? JSON.stringify({ phase: 'runs' })
      : null;
  const done = cursor === null;
  await tx
    .update(schema.sinks)
    .set({ backfillCursor: cursor, ...(done ? { backfillCompletedAt: now } : {}), updatedAt: now })
    .where(eq(schema.sinks.id, sink.id));
  return {
    ...base,
    subjects: page.length,
    enqueued: deliveries.length,
    deliveries,
    cursor,
    done,
  };
}
