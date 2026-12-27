import { isWorkspaceId, schema, type TenantTx } from '@ocmgr/db';
import { loadSinkCatalogue } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { RECORDED_MILESTONE_SQL } from '../analytics-contribution.js';
import { notErasedActivitySql } from '../erasedGuard.js';
import { memberActivityFields, SINK_ACTIVITY_WINDOW_DAYS } from '../sinks-render.js';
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
      .map((f) => ({ source, target: f.to })),
  );
}

export type Expiry = NonNullable<SinkRow['activityExpiryPosition']>;
/** The oldest-feed index pages past the cutoff even when the event ledger is quiet.
 * Advance only over actual rows, preserving microseconds and ties. A late insert
 * behind this cursor is handled by its own activity.created at current values. */
export function expiryPage(sink: SinkRow, limit: number) {
  const cursor = sink.activityExpiryPosition;
  const window = sql`${`${SINK_ACTIVITY_WINDOW_DAYS} days`}::interval`;
  const lower = cursor
    ? sql`(occurred_at, id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
    : sql`occurred_at >= ${sink.activityRefreshFrom.toISOString()}::timestamptz - ${window}`;
  return sql`to_jsonb(array(
    select jsonb_build_object('at',occurred_at::text,'id',id) from ${schema.activityEvents}
    where type not in ${RECORDED_MILESTONE_SQL} and ${lower} and occurred_at < now() - ${window}
    order by occurred_at, id limit ${limit}))`;
}
export async function expiredActivities(tx: TenantTx, sink: SinkRow, rows: Expiry[]) {
  const cursor = sink.activityExpiryPosition;
  const last = rows.at(-1);
  if (!last) return [];
  // A competing settings edit can hold this row. Leave the page for next time.
  const moved = await tx.execute(sql`
    update ${sinks} s set activity_expiry_position = ${JSON.stringify(last)}::jsonb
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
  expired: readonly Expiry[],
): Promise<PendingSinkDelivery[]> {
  const fields = memberActivityMapping(sink);
  if (!fields.length) return [];
  const triggers = new Map<string, string>();
  for (const event of events) {
    const id = event.payload?.activity_id;
    if (typeof id === 'string' && isWorkspaceId(id)) triggers.set(id.toLowerCase(), event.id);
  }
  const ids = [...new Set([...triggers.keys(), ...expired.map((e) => e.id)])];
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
        live ?? deterministicId('member-activity-expiry', owner.id, owner.member_id),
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
    // An expiry alone may update a previously exported count, never create a new copy.
    if (
      !in_flight &&
      !fields.some(
        ({ source, target }) =>
          (liveIds.has(eventId) ||
            (source === 'activity_90d' && previous?.[target] !== undefined)) &&
          values[source] !== (previous?.[target] ?? (source === 'activity_90d' ? 0 : undefined)),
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
