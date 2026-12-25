import { schema, type TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import { AnalyticsSinkConfig, analyticsAdapter, sinkMappingById } from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { notErasedActivitySql } from '../erasedGuard.js';
import { organisationReadySql } from '../organisation-erasure.js';
import { renderSinkSubjects } from '../sinks-render.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from '../team-state.js';
import { rearmableActivityDelivery, rearmDeliveries } from './activity-backfill.js';
import { analyticsUserKey } from './analytics-render.js';
import { backfillTestEntries, testEntries, testEvents } from './analytics-tests.js';
import type { BackfillSinkPageResult } from './backfill.js';
import {
  organisationSinkPredicate,
  sinkPredicate,
  sinkRow,
  validateAnalyticsConfig,
} from './configuration.js';
import { memberBackfillPredicate } from './copy-evidence.js';
import { insertSinkDeliveries, type PendingSinkDelivery } from './queue.js';
import { backfillEventId, deterministicId, SinkFilter, type SinkRow } from './shared.js';

export async function audience(tx: TenantTx, sink: SinkRow) {
  const filter = await sinkPredicate(tx, SinkFilter.parse(sink.filter));
  const outside = isOutsideCommunitySql(await getWorkspaceSettings(tx));
  return sql`m.status = 'active' and not ${outside} and ${filter ?? sql`true`}
    and not exists (select 1 from audit_events e where e.action = 'member.redacted' and e.subjects->>'memberId' = m.id::text)`;
}

export interface SinkBackfillPreview {
  users: number;
  events: number;
  groups: number;
}
/** Read-only, same audience and key guards as delivery. No cursor or audit writes. */
export async function previewSinkBackfill(tx: TenantTx, ref: string): Promise<SinkBackfillPreview> {
  const sink = await sinkRow(tx, ref);
  const result = { users: 0, events: 0, groups: 0 };
  if (sink.subject === 'organisation') {
    const predicate = await organisationSinkPredicate(tx, SinkFilter.parse(sink.filter));
    result.groups = Number(
      (
        await tx.execute<{ n: string }>(
          sql`select count(*) as n from organisations o where ${predicate} and ${organisationReadySql(sql`o.id`)}`,
        )
      ).rows[0]?.n ?? 0,
    );
    return result;
  }
  if (sink.kind === 'warehouse' && sink.subject === 'activity') {
    const predicate = await audience(tx, sink);
    const guard = await notErasedActivitySql(tx);
    result.events = Number(
      (
        await tx.execute<{ n: string }>(
          sql`select count(*) as n from activity_events a join identities i on i.id = a.identity_id join members m on m.id = i.member_id left join member_profiles p on p.member_id = m.id where ${predicate} and ${guard ?? sql`true`} and not exists (select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid and d.activity_id = a.id and not ${rearmableActivityDelivery('d', sql`i.member_id`)})`,
        )
      ).rows[0]?.n ?? 0,
    );
    return result;
  }
  if (sink.kind !== 'analytics') {
    const predicate = await sinkPredicate(tx, SinkFilter.parse(sink.filter));
    result.users = Number(
      (
        await tx.execute<{ n: string }>(
          sql`select count(*) as n from members m left join member_profiles p on p.member_id = m.id where ${memberBackfillPredicate(sink, predicate)}`,
        )
      ).rows[0]?.n ?? 0,
    );
    return result;
  }
  const predicate = await audience(tx, sink);
  const activityEligible = (await notErasedActivitySql(tx)) ?? sql`true`;
  const personal = await eventsIncludePersonalData(tx);
  const config = AnalyticsSinkConfig.parse(sink.config);
  await validateAnalyticsConfig(tx, sinkMappingById(sink.mapping), sink.config);
  let cursor: string | undefined;
  const groups = new Set<string>();
  const sending = new Set<string>();
  for (;;) {
    const page = (
      await tx.execute<{
        id: string;
      }>(sql`select m.id from members m left join member_profiles p on p.member_id = m.id
      where ${predicate} ${cursor ? sql`and m.id > ${cursor}::uuid` : sql``} order by m.id limit 500`)
    ).rows;
    if (!page.length) break;
    const subjects = await renderSinkSubjects(
      tx,
      page.map((m) => m.id),
      { includePersonalData: personal },
    );
    const pageIds = sql.join(
      page.map((m) => sql`${m.id}::uuid`),
      sql`, `,
    );
    const stickyRows = (
      await tx.execute<{ member_id: string; far_id: string }>(sql`
      select distinct on (member_id) member_id, far_id from sink_deliveries
      where sink_id = ${sink.id}::uuid and member_id in (${pageIds}) and far_id is not null
      order by member_id, sequence`)
    ).rows;
    const stickyIds = new Map(stickyRows.map((r) => [r.member_id, r.far_id]));
    const customRows = config.user_key.startsWith('custom_field:')
      ? await tx
          .select({
            member_id: schema.memberCustomValues.memberId,
            value: schema.memberCustomValues.value,
          })
          .from(schema.memberCustomValues)
          .innerJoin(
            schema.customFields,
            eq(schema.customFields.id, schema.memberCustomValues.fieldId),
          )
          .where(
            and(
              inArray(
                schema.memberCustomValues.memberId,
                page.map((m) => m.id),
              ),
              eq(schema.customFields.key, config.user_key.slice(13)),
              isNull(schema.customFields.archivedAt),
            ),
          )
      : [];
    const customValues = new Map(customRows.map((r) => [r.member_id, r.value]));
    const candidates = page.flatMap((member) => {
      const subject = subjects.get(member.id);
      const sticky = stickyIds.get(member.id);
      const userId = subject
        ? analyticsUserKey(
            config,
            subject,
            analyticsAdapter(sinkMappingById(sink.mapping).sink.adapter),
            personal,
            customValues.get(member.id) ?? undefined,
            sticky,
          )
        : undefined;
      return userId ? [{ id: member.id, userId }] : [];
    });
    const keys = candidates.map((c) => c.userId);
    const blocked = keys.length
      ? new Set(
          (
            await tx.execute<{ far_id: string }>(sql`
      select distinct d.far_id from sink_deliveries d where d.sink_id = ${sink.id}::uuid
      and d.far_id in (${sql.join(
        keys.map((key) => sql`${key}`),
        sql`, `,
      )})
      and exists (select 1 from sink_deliveries r where r.sink_id = d.sink_id and r.member_id = d.member_id and r.action = 'redact')`)
          ).rows.map((r) => r.far_id),
        )
      : new Set<string>();
    const selected = candidates.filter((c) => !blocked.has(c.userId)).map((c) => c.id);
    if (config.groups) {
      const orgPredicate = await organisationSinkPredicate(tx, {});
      for (const org of (
        await tx.execute<{ id: string }>(sql`
        select o.id from organisations o where ${orgPredicate} and ${organisationReadySql(sql`o.id`)}
        and exists (select 1 from organisation_members om where om.organisation_id = o.id and om.member_id in (${pageIds}))`)
      ).rows)
        groups.add(org.id);
    }
    result.users += selected.length;
    if (config.outcome_tests) for (const id of selected) sending.add(id);
    if (selected.length) {
      const ids = sql.join(
        selected.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      result.events += Number(
        (
          await tx.execute<{
            n: string;
          }>(sql`select count(*) as n from activity_events a join identities i on i.id = a.identity_id
        where i.member_id in (${ids}) and ${activityEligible} and not exists (select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid and d.activity_id = a.id and not ${rearmableActivityDelivery('d', sql`i.member_id`)})`)
        ).rows[0]?.n ?? 0,
      );
    }
    cursor = page.at(-1)?.id;
    if (page.length < 500) break;
  }
  let after: string | undefined;
  while (sending.size) {
    const { page, last } = await testEntries(tx, after, 500);
    const { rows, rearm } = await testEvents(
      tx,
      sink,
      page.filter((entry) => sending.has(entry.member_id)),
      true,
    );
    result.events += rows.length + rearm.length;
    after = last;
    if (!after) break;
  }
  result.groups = groups.size;
  return result;
}

type Position = { phase: 'users' | 'groups' | 'events' | 'tests'; id?: string; time?: string };
/** Each phase drains before the next. Activity keysets use (occurred_at,id),
 * bounded by created_at at run start, so silent historical imports are included. */
export async function analyticsBackfillPage(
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
  // One page in flight. This preserves phase and global oldest-first order even
  // when a user is rate limited. The sweep recovers its pending rows.
  const pending = (
    await tx.execute(
      sql`select id from sink_deliveries where sink_id = ${sink.id}::uuid and usage_backfill is true and status = 'pending' limit 1`,
    )
  ).rows;
  if (pending.length) return { ...base, waitSeconds: 30 };
  const pos: Position = sink.backfillCursor
    ? (JSON.parse(sink.backfillCursor) as Position)
    : { phase: 'users' };
  const config = AnalyticsSinkConfig.parse(sink.config);
  const predicate = await audience(tx, sink);
  const activityEligible = (await notErasedActivitySql(tx)) ?? sql`true`;
  const selected = sql`select m.id from members m left join member_profiles p on p.member_id = m.id where ${predicate}`;
  const rows: PendingSinkDelivery[] = [];
  let activities: { id: string; member_id: string; occurred_at: string }[] = [];
  let last: Position | undefined;
  let tests: { id: string; memberId: string }[] = [];
  if (pos.phase === 'users') {
    for (const m of (
      await tx.execute<{
        id: string;
      }>(sql`select m.id from members m left join member_profiles p on p.member_id = m.id where ${predicate}
      ${pos.id ? sql`and m.id > ${pos.id}::uuid` : sql``} order by m.id limit ${size}`)
    ).rows) {
      rows.push({
        sinkId: sink.id,
        eventId: backfillEventId(sink.id, m.id, run),
        subjectKind: 'member',
        subjectId: m.id,
        memberId: m.id,
        action: 'upsert',
        usageBackfill: true,
      });
      last = { phase: 'users', id: m.id };
    }
  } else if (pos.phase === 'groups') {
    if (config.groups)
      for (const org of (
        await tx.execute<{
          id: string;
        }>(sql`select o.id from organisations o where not exists (select 1 from organisation_aliases al where al.alias_key = o.key and al.removed_at is null)
      and exists (select 1 from organisation_members om where om.organisation_id = o.id and om.member_id in (${selected}))
      ${pos.id ? sql`and o.id > ${pos.id}::uuid` : sql``} order by o.id limit ${size}`)
      ).rows) {
        rows.push({
          sinkId: sink.id,
          eventId: backfillEventId(sink.id, org.id, run),
          subjectKind: 'organisation',
          subjectId: org.id,
          organisationId: org.id,
          action: 'upsert',
          usageBackfill: true,
        });
        last = { phase: 'groups', id: org.id };
      }
  } else if (pos.phase === 'tests') {
    if (config.outcome_tests) {
      const { page, last: id } = await testEntries(tx, pos.id, size, predicate);
      tests = await backfillTestEntries(tx, sink, page, now);
      if (id) last = { phase: 'tests', id };
    }
  } else {
    activities = (
      await tx.execute<{
        id: string;
        member_id: string;
        occurred_at: string;
      }>(sql`select a.id, i.member_id, a.occurred_at::text as occurred_at from activity_events a join identities i on i.id = a.identity_id
      where i.member_id in (${selected}) and ${activityEligible} and a.created_at <= ${run}::timestamptz
      ${pos.id && pos.time ? sql`and (a.occurred_at, a.id) > (${pos.time}::timestamptz, ${pos.id}::uuid)` : sql``}
      order by a.occurred_at, a.id limit ${size}`)
    ).rows;
    // Somebody who joined the audience after the users phase passed them has no
    // identify yet, and an event before its identify is refused for good.
    const memberIds = [...new Set(activities.map((a) => a.member_id))];
    if (memberIds.length)
      for (const m of (
        await tx.execute<{ id: string }>(sql`select m.id from members m where m.id in (${sql.join(
          memberIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}) and not exists (select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid and d.member_id = m.id
          and d.action = 'upsert' and d.activity_id is null and d.analytics_event is null
          and d.status in ('pending', 'sent')) order by m.id`)
      ).rows)
        rows.push({
          sinkId: sink.id,
          eventId: backfillEventId(sink.id, m.id, run),
          subjectKind: 'member',
          subjectId: m.id,
          memberId: m.id,
          action: 'upsert',
          usageBackfill: true,
        });
    for (const a of activities) {
      rows.push({
        sinkId: sink.id,
        eventId: deterministicId('analytics-activity', sink.id, a.id),
        subjectKind: 'activity',
        subjectId: a.member_id,
        memberId: a.member_id,
        activityId: a.id,
        ...(config.event_format === 'descriptive'
          ? {
              analyticsEvent: {
                type: 'activity',
                time: Date.parse(a.occurred_at),
                format: 'descriptive' as const,
              },
            }
          : {}),
        action: 'upsert',
        usageBackfill: true,
      });
      last = { phase: 'events', id: a.id, time: a.occurred_at };
    }
  }
  const created = await insertSinkDeliveries(tx, rows);
  // As for warehouse activities: a skipped upsert would never go again under
  // the unique key, so the walk re-arms it.
  const rearmed = await rearmDeliveries(tx, sink.id, activities, now);
  const subjects = new Map(activities.map((a) => [a.id, a.member_id]));
  // The final nonempty page must drain too before streaming resumes.
  const phases = ['users', 'groups', 'events', ...(config.outcome_tests ? ['tests'] : [])];
  const following = phases[phases.indexOf(pos.phase) + 1];
  // Turning the option off mid-walk leaves a phase that is no longer listed.
  const done = !last && (following === undefined || !phases.includes(pos.phase));
  const next = last ?? { phase: following };
  const cursor = done ? null : JSON.stringify(next);
  await tx
    .update(schema.sinks)
    .set({ backfillCursor: cursor, ...(done ? { backfillCompletedAt: now } : {}), updatedAt: now })
    .where(eq(schema.sinks.id, sink.id));
  return {
    ...base,
    subjects: rows.length + tests.length,
    enqueued: created.length + rearmed.length + tests.length,
    deliveries: [
      ...created.map((d) => ({
        id: d.deliveryId,
        subjectId: d.subjectId,
        ...(d.memberId ? { memberId: d.memberId } : {}),
      })),
      ...rearmed.map((d) => {
        const memberId = subjects.get(d.ref) as string;
        return { id: d.id, subjectId: memberId, memberId };
      }),
      ...tests.map((d) => ({ ...d, subjectId: d.memberId })),
    ],
    cursor,
    done,
  };
}
