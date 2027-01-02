import { schema, type TenantTx } from '@ocmgr/db';
import { AnalyticsSinkConfig, analyticsAdapter, sinkMappingById } from '@ocmgr/pieces-host';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { notErasedActivitySql } from '../erasedGuard.js';
import { organisationReadySql } from '../organisation-erasure.js';
import { organisationExportableSql } from '../organisation-send.js';
import { renderSinkSubjects } from '../sinks-render.js';
import { getWorkspaceSettings } from '../team-state.js';
import { audience, rearmableActivityDelivery, rearmDeliveries } from './activity-backfill.js';
import { analyticsUserKey } from './analytics-render.js';
import { testEntries, testEvents } from './analytics-tests.js';
import type { BackfillSinkPageResult } from './backfill.js';
import { backfillScopeVersion } from './backfill-scope.js';
import {
  organisationSinkPredicate,
  sinkPredicate,
  sinkRow,
  validateAnalyticsConfig,
} from './configuration.js';
import { memberBackfillPredicate, possibleSinkCopy } from './copy-evidence.js';
import { insertSinkDeliveries, type PendingSinkDelivery } from './queue.js';
import { backfillEventId, deterministicId, SinkFilter, type SinkRow } from './shared.js';
import { previewWorkflowEvents, workflowPage } from './workflow-events.js';

/** Resolve a bounded page without reserving destination IDs or sending any records. */
export async function analyticsMembersWithKey(
  tx: TenantTx,
  sink: SinkRow,
  ids: string[],
  config: AnalyticsSinkConfig,
  personal: boolean,
): Promise<string[]> {
  if (!ids.length || (!personal && config.user_key === 'verified_email')) return [];
  const adapter = analyticsAdapter(sinkMappingById(sink.mapping).sink.adapter);
  const subjects =
    config.user_key === 'verified_email'
      ? await renderSinkSubjects(tx, ids, { includePersonalData: personal })
      : undefined;
  const stickyRows = (
    await tx.execute<{ member_id: string; far_id: string }>(sql`
      select distinct on (member_id) member_id, far_id from sink_deliveries
      where sink_id = ${sink.id}::uuid and member_id = any(${sql.param(ids)}::uuid[]) and far_id is not null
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
            inArray(schema.memberCustomValues.memberId, ids),
            eq(schema.customFields.key, config.user_key.slice(13)),
            isNull(schema.customFields.archivedAt),
          ),
        )
    : [];
  const customValues = new Map(customRows.map((r) => [r.member_id, r.value]));
  const candidates = ids.flatMap((id) => {
    const subject = subjects?.get(id) ?? { member_id: id };
    const sticky = stickyIds.get(id);
    const userId = analyticsUserKey(
      config,
      subject,
      adapter,
      personal,
      customValues.get(id) ?? undefined,
      sticky,
    );
    return userId ? [{ id, userId }] : [];
  });
  const keys = candidates.map((c) => c.userId);
  const blocked = keys.length
    ? new Set(
        (
          await tx.execute<{ far_id: string }>(sql`
      select distinct d.far_id from sink_deliveries d where d.sink_id = ${sink.id}::uuid
      and d.far_id = any(${sql.param(keys)}::text[])
      and (d.action = 'redact' or exists (
        select 1 from sink_deliveries r where r.sink_id = d.sink_id
        and r.member_id = d.member_id and r.action = 'redact'))`)
        ).rows.map((r) => r.far_id),
      )
    : new Set<string>();
  return candidates.filter((c) => !blocked.has(c.userId)).map((c) => c.id);
}

export interface SinkBackfillPreview {
  scopeVersion: string;
  users: number;
  events: number;
  groups: number;
}
/** Read-only, same audience and key guards as delivery. No cursor or audit writes. */
export async function previewSinkBackfill(tx: TenantTx, ref: string): Promise<SinkBackfillPreview> {
  const sink = await sinkRow(tx, ref);
  // Bind first so an arrival during the counts invalidates confirmation.
  const scopeVersion = await backfillScopeVersion(tx, sink);
  const result = { scopeVersion, users: 0, events: 0, groups: 0 };
  if (sink.subject === 'organisation') {
    const predicate = await organisationSinkPredicate(tx, SinkFilter.parse(sink.filter));
    const exportable = organisationExportableSql(await getWorkspaceSettings(tx));
    result.groups = Number(
      (
        await tx.execute<{ n: string }>(
          sql`select count(*) as n from organisations o where ${predicate} and ${organisationReadySql(sql`o.id`)} and ${exportable}`,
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
    result.events += await previewWorkflowEvents(tx, sink, predicate);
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
  const settings = await getWorkspaceSettings(tx);
  const config = AnalyticsSinkConfig.parse(sink.config);
  await validateAnalyticsConfig(tx, sinkMappingById(sink.mapping), sink.config);
  let cursor: string | undefined;
  const orgPredicate = config.groups ? await organisationSinkPredicate(tx, {}) : undefined;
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
    const ids = page.map((member) => member.id);
    const selected = await analyticsMembersWithKey(
      tx,
      sink,
      ids,
      config,
      settings.eventsIncludePersonalData,
    );
    if (orgPredicate) {
      // A previously sent group may still receive a clearing update.
      for (const org of (
        await tx.execute<{ id: string }>(sql`
        select o.id from organisations o where ${orgPredicate} and ${organisationReadySql(sql`o.id`)}
        and exists (select 1 from organisation_members om where om.organisation_id = o.id and om.member_id = any(${sql.param(ids)}::uuid[]))
        and (${organisationExportableSql(settings)} or exists (
          select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid
          and d.organisation_id = o.id and ${possibleSinkCopy('d')}))`)
      ).rows)
        groups.add(org.id);
    }
    result.users += selected.length;
    if (config.outcome_tests || config.workflow_events) for (const id of selected) sending.add(id);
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
  while (config.outcome_tests && sending.size) {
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
  result.events += await previewWorkflowEvents(tx, sink, predicate, sending);
  result.groups = groups.size;
  return result;
}

type Position = {
  action?: string;
  phase: 'users' | 'groups' | 'events' | 'tests' | 'runs' | 'outreach' | 'reconcile';
  id?: string;
  time?: string;
  through?: { id: string; time: string };
};

async function lateIdentifies(
  tx: TenantTx,
  sinkId: string,
  run: string,
  pos: Position,
  members: string[],
): Promise<PendingSinkDelivery[]> {
  if (!members.length) return [];
  // Lock all holders in order before inserts or rearms can take member locks.
  // Live writes wait for the walk. Only sent identifies satisfy the prerequisite.
  // Stop after a vendor refusal or exhausted retries in this run. Leaving the
  // audience skips locally, before analytics reserves a far ID.
  const { rows } = await tx.execute<{ id: string; needed: boolean }>(sql`
    select m.id, not exists (
      select 1 from sink_deliveries d where d.sink_id = ${sinkId}::uuid and d.member_id = m.id
        and d.action = 'upsert' and d.activity_id is null and d.analytics_event is null
        and (d.status = 'sent' or (d.usage_backfill and d.created_at >= ${run}::timestamptz
          and (d.status = 'failed' or (d.status = 'skipped' and d.far_id is not null))))
    ) as needed from members m where m.id = any(${sql.param(members)}::uuid[])
    order by m.id for key share of m`);
  return rows
    .filter((m) => m.needed)
    .map(({ id }) => ({
      sinkId,
      eventId: deterministicId('analytics-late-identify', sinkId, id, run, pos.phase, pos.id ?? ''),
      subjectKind: 'member',
      subjectId: id,
      memberId: id,
      action: 'upsert',
      usageBackfill: true,
    }));
}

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
  let rearm: { id: string; member_id: string }[] = [];
  let last: Position | undefined;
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
  } else if (pos.phase === 'runs' || pos.phase === 'outreach') {
    if (config.workflow_events) {
      const page = await workflowPage(tx, sink, { ...pos, phase: pos.phase }, size, predicate, run);
      rows.push(...page.rows);
      rearm = page.rearm;
      last = page.next;
    }
  } else if (pos.phase === 'tests') {
    if (config.outcome_tests) {
      const { page, last: id } = await testEntries(tx, pos.id, size, predicate);
      const events = await testEvents(tx, sink, page, true);
      rows.push(...events.rows);
      rearm = events.rearm;
      if (id) last = { phase: 'tests', id };
    }
  } else {
    const after =
      pos.id && pos.time
        ? sql`and (a.occurred_at, a.id) > (${pos.time}::timestamptz, ${pos.id}::uuid)`
        : sql``;
    let scope = after;
    if (pos.phase === 'reconcile') {
      // Freeze the upper bound even if live imports keep extending the index.
      // Scan up to ten raw pages so sparse audiences need fewer jobs.
      const keys = sql`select a.id, a.occurred_at::text as time from activity_events a
        where a.workspace_id = ${tx.workspaceId}`;
      type Key = NonNullable<Position['through']>;
      const through =
        pos.through ??
        (await tx.execute<Key>(sql`${keys} order by a.occurred_at desc, a.id desc limit 1`))
          .rows[0];
      const window = through
        ? (
            await tx.execute<Key>(sql`${keys} ${after}
        and (a.occurred_at, a.id) <= (${through.time}::timestamptz, ${through.id}::uuid)
        order by a.occurred_at, a.id limit ${10 * size}`)
          ).rows
        : [];
      const end = window.at(-1);
      if (end && through) last = { phase: 'reconcile', ...end, through };
      scope = sql`and a.id = any(${sql.param(window.map((a) => a.id))}::uuid[])
        and not exists (select 1 from sink_deliveries d where d.sink_id = ${sink.id}::uuid
          and d.activity_id = a.id and not ${rearmableActivityDelivery('d', sql`i.member_id`)})`;
    }
    const activities = (
      await tx.execute<{
        id: string;
        member_id: string;
        occurred_at: string;
      }>(sql`select a.id, i.member_id, a.occurred_at::text as occurred_at from activity_events a join identities i on i.id = a.identity_id
      where i.member_id in (${selected}) and ${activityEligible} and a.created_at <= ${run}::timestamptz
      ${scope} order by a.occurred_at, a.id limit ${size}`)
    ).rows;
    // A full page can leave more matches in the window. Only a short page
    // proves we can advance past the remaining raw keys.
    const tail = activities.at(-1);
    if (tail && (pos.phase === 'events' || activities.length === size))
      last = { ...last, phase: pos.phase, id: tail.id, time: tail.occurred_at };
    rearm = activities;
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
    }
  }

  const workflows = pos.phase === 'runs' || pos.phase === 'outreach';
  const byEvent = pos.phase === 'tests' || workflows;
  const members = rearm.map((r) => r.member_id);
  if (byEvent) members.push(...rows.map((r) => r.subjectId));
  const identifies = await lateIdentifies(tx, sink.id, run, pos, members);
  // If prerequisites would exceed the reconcile budget, drain them first
  // and revisit the same window with its original upper bound.
  const identifyFirst = pos.phase === 'reconcile' && identifies.length + rows.length > size;
  const created = await insertSinkDeliveries(
    tx,
    identifyFirst ? identifies : [...identifies, ...rows],
  );
  if (identifyFirst) {
    if (created.length && last?.through) {
      last = { ...pos, through: last.through };
      rows.length = 0;
      rearm = [];
    } else {
      // A replay can find every deterministic identify already recorded.
      created.push(...(await insertSinkDeliveries(tx, rows)));
    }
  }
  const rearmed = new Map(
    (await rearmDeliveries(tx, sink.id, rearm, now, byEvent ? 'event_id' : 'activity_id')).map(
      (r) => [r.ref, r.id],
    ),
  );
  const deliveries: BackfillSinkPageResult['deliveries'] = [];
  const activities = new Map<string, string>();
  for (const row of created) {
    if (row.activityId) activities.set(row.activityId, row.deliveryId);
    else if (!row.analyticsEvent)
      deliveries.push({
        id: row.deliveryId,
        subjectId: row.subjectId,
        ...(row.memberId ? { memberId: row.memberId } : {}),
      });
  }
  const firstEvent = deliveries.length;
  // Activities retain page order. A rearmed test join precedes a new result.
  for (const row of rearm) {
    const id = rearmed.get(row.id) ?? activities.get(row.id);
    if (id) deliveries.push({ id, memberId: row.member_id, subjectId: row.member_id });
  }
  for (const row of created)
    if (row.analyticsEvent && !row.activityId)
      deliveries.push({ id: row.deliveryId, memberId: row.subjectId, subjectId: row.subjectId });
  if (rearmed.size) {
    // Rearming keeps the old sequence. Claims and recovery must see the same
    // order as the jobs, including an identify inserted on this page.
    const ids = deliveries.slice(firstEvent).map((d) => d.id);
    await tx.execute(sql`with ordered as (
      select id, nextval('sink_deliveries_sequence_seq') as seq
      from unnest(${sql.param(ids)}::uuid[]) with ordinality as page(id, n) order by n
    ) update sink_deliveries d set sequence = ordered.seq from ordered where d.id = ordered.id`);
  }
  // The final nonempty page must drain too before streaming resumes.
  const phases = [
    'users',
    'groups',
    'events',
    ...(config.outcome_tests || pos.phase === 'tests' ? ['tests'] : []),
    ...(config.workflow_events || workflows ? ['runs', 'outreach'] : []),
    'reconcile',
  ];
  const following = phases[phases.indexOf(pos.phase) + 1];
  const done = !last && following === undefined;
  const next = last ?? { phase: following };
  const cursor = done ? null : JSON.stringify(next);
  await tx
    .update(schema.sinks)
    .set({ backfillCursor: cursor, ...(done ? { backfillCompletedAt: now } : {}), updatedAt: now })
    .where(eq(schema.sinks.id, sink.id));
  return {
    ...base,
    subjects: byEvent ? deliveries.length : rows.length + identifies.length,
    enqueued: deliveries.length,
    deliveries,
    cursor,
    done,
  };
}
