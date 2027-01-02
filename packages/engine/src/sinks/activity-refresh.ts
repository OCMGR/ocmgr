import { isWorkspaceId, schema, type TenantTx } from '@ocmgr/db';
import { loadSinkCatalogue, sinkFieldTime } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { RECORDED_MILESTONE_SQL } from '../analytics-contribution.js';
import { notErasedActivitySql } from '../erasedGuard.js';
import { memberActivityFields, sinkActivityInterval, sinkActivityWindow } from '../sinks-render.js';
import type { PendingSinkDelivery } from './queue.js';
import { deterministicId, type SinkRow, sinks } from './shared.js';

const sources = ['activity_90d', 'first_seen', 'last_seen'] as const;
let catalogue: ReturnType<typeof loadSinkCatalogue> | undefined;

/** Same source-or-destination allow-list as applySinkFields. These are public scalar fields. */
export function memberActivityMapping(sink: SinkRow) {
  if (
    sink.subject !== 'member' ||
    sink.kind === 'analytics' ||
    !sink.topics.includes('member.updated')
  )
    return [];
  catalogue ??= loadSinkCatalogue();
  const mapping = catalogue.byId.get(sink.mapping);
  if (!mapping) return [];
  return sources.flatMap((source) =>
    mapping.fields
      .filter(
        (f) =>
          f.from === `/${source}` &&
          (!sink.fields.length || sink.fields.includes(source) || sink.fields.includes(f.to)),
      )
      .map((f) => ({ source, target: f.to, precision: f.precision })),
  );
}

export type WindowCrossing = NonNullable<SinkRow['activityExpiryPosition']> & {
  kind: 'expiry' | 'entry' | 'historical' | 'skip';
};
/** Merge two bounded index walks on the existing expiry timeline. An activity
 * already present before its occurrence enters at occurred_at (represented
 * here as occurred_at - window) and expires one window later. Ordinary rows
 * get their own activity.created and only advance the entry scan. Applying
 * the page limit before dropping those rows bounds the work on quiet sinks.
 * The inclusive lower bound expires one PostgreSQL tick after it is
 * reached. Order that crossing one microsecond later so an entry at now
 * cannot advance the cursor past a still-counted expiry with a lower UUID.
 * Keep the inverse adjustment on the parameter for the index walk. */
export function windowPage(sink: SinkRow, limit: number) {
  const cursor = sink.activityExpiryPosition;
  const window = sinkActivityInterval;
  const tick = sql`interval '1 microsecond'`;
  const lower = cursor
    ? sql`(occurred_at, id) > (${cursor.at}::timestamptz - ${tick}, ${cursor.id}::uuid)`
    : sql`occurred_at >= ${sink.activityRefreshFrom.toISOString()}::timestamptz - ${window}`;
  const start = sql`${sink.activityRefreshFrom.toISOString()}::timestamptz`;
  const entryLower = cursor
    ? sql`(occurred_at,id) > (${cursor.at}::timestamptz + ${window}, ${cursor.id}::uuid)`
    : sql`occurred_at >= ${start}`;
  return sql`to_jsonb(array(
    select jsonb_build_object('at',boundary::text,'id',id,'kind',kind) from (
      (select occurred_at + ${tick} as boundary, id, 'expiry' as kind from ${schema.activityEvents}
       where type not in ${RECORDED_MILESTONE_SQL} and ${lower} and occurred_at < ${sinkActivityWindow.start}
       order by occurred_at,id limit ${limit})
      union all
      (select occurred_at - ${window} as boundary, id,
          case when created_at >= occurred_at or type in ${RECORDED_MILESTONE_SQL} then 'skip'
               when created_at < ${start} then 'historical'
               else 'entry' end as kind
       from ${schema.activityEvents}
       where ${entryLower} and occurred_at <= ${sinkActivityWindow.end}
       order by occurred_at,id limit ${limit})
    ) crossings order by boundary,id limit ${limit}))`;
}
export async function advanceWindow(tx: TenantTx, sink: SinkRow, rows: WindowCrossing[]) {
  const cursor = sink.activityExpiryPosition;
  const last = rows.at(-1);
  if (!last) return [];
  // A competing settings edit can hold this row. Leave the page for next time.
  const moved = await tx.execute(sql`
    update ${sinks} s set activity_expiry_position = ${JSON.stringify({ at: last.at, id: last.id })}::jsonb
    from (select id from ${sinks} where id = ${sink.id}::uuid for no key update skip locked) l
    where s.id = l.id and s.activity_expiry_position is not distinct from ${cursor ? JSON.stringify(cursor) : null}::jsonb returning s.id`);
  return moved.rows.length ? rows : [];
}

type Trigger = { id: string; payload: Record<string, unknown> };

/** Collapse a page by current owner, never by an event's pre-merge member ID.
 * Run after ordinary deliveries: an unclaimed upsert already renders the latest
 * values. A leased write may have rendered earlier, so recheck at delivery too. */
export async function activityRefreshes(
  tx: TenantTx,
  sink: SinkRow,
  events: readonly Trigger[],
  crossings: readonly WindowCrossing[],
): Promise<PendingSinkDelivery[]> {
  const fields = memberActivityMapping(sink);
  if (!fields.length) return [];
  const triggers = new Map<string, string>();
  for (const event of events) {
    const id = event.payload?.activity_id;
    if (typeof id === 'string' && isWorkspaceId(id)) triggers.set(id.toLowerCase(), event.id);
  }
  for (const e of crossings) {
    if (e.kind === 'entry' && !triggers.has(e.id))
      triggers.set(e.id, deterministicId('member-activity-entry', e.id));
  }
  const historical = new Set(crossings.filter((e) => e.kind === 'historical').map((e) => e.id));
  const ids = [...new Set([...triggers.keys(), ...crossings.map((e) => e.id)])];
  if (!ids.length) return [];
  const guard = await notErasedActivitySql(tx);
  const owners = await tx.execute<{ id: string; member_id: string }>(sql`
    select a.id, i.member_id from ${schema.activityEvents} a
    join ${schema.identities} i on i.id = a.identity_id
    join ${schema.members} m on m.id = i.member_id and m.status = 'active'
    where a.type not in ${RECORDED_MILESTONE_SQL} and a.id = any(${sql.param(ids)}::uuid[]) and ${guard ?? sql`true`}`);
  const candidates = new Map<string, string>();
  for (const owner of owners.rows) {
    const live = triggers.get(owner.id);
    if (live || !candidates.has(owner.member_id))
      candidates.set(
        owner.member_id,
        live ??
          deterministicId(
            historical.has(owner.id) ? 'member-activity-entry' : 'member-activity-expiry',
            owner.id,
            owner.member_id,
          ),
      );
  }
  if (!candidates.size) return [];
  const history = await tx.execute<{
    id: string;
    previous: Record<string, unknown> | null;
    in_flight: boolean;
  }>(sql`
    select m.id, sent.sent_fields as previous, exists (
      select 1 from sink_deliveries d where d.sink_id=${sink.id}::uuid and d.member_id=m.id
        and d.action='upsert' and d.status='pending' and (d.leased_until is not null or d.attempts>0)
    ) as in_flight
    from unnest(${sql.param([...candidates.keys()])}::uuid[]) m(id)
    left join lateral (
      select d.sent_fields from sink_deliveries d
      where d.sink_id = ${sink.id}::uuid and d.member_id=m.id and d.status='sent'
      order by d.sequence desc limit 1
    ) sent on true
    where not exists (select 1 from sink_deliveries d
      where d.sink_id = ${sink.id}::uuid and d.member_id=m.id and d.action='upsert'
        and d.status='pending' and d.leased_until is null and d.attempts=0)`);
  const current = await memberActivityFields(
    tx,
    history.rows.map((r) => r.id),
    guard,
  );
  const result: PendingSinkDelivery[] = [];
  const liveIds = new Set(triggers.values());
  for (const { id, previous, in_flight } of history.rows) {
    const eventId = candidates.get(id);
    const values = current.get(id);
    if (!eventId || !values) continue;
    // Expiries and pre-subscription arrivals may only refresh an existing count.
    if (
      !in_flight &&
      !fields.some(
        ({ source, target, precision }) =>
          (liveIds.has(eventId) ||
            (source === 'activity_90d' && previous?.[target] !== undefined)) &&
          sinkFieldTime({ precision }, values[source]) !==
            (previous?.[target] ?? (source === 'activity_90d' ? 0 : undefined)),
      )
    )
      continue;
    result.push({
      sinkId: sink.id,
      eventId,
      subjectKind: 'member',
      memberId: id,
      subjectId: id,
      action: 'upsert',
      activityRefresh: true,
    });
  }
  return result;
}
