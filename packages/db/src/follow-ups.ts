/**
 * Whose the status and the snooze of a segment membership are, once a merge or
 * an undo has touched them (`segment_memberships.follow_up`, ADR 0023).
 *
 * A status on a filter's membership is on a row that cannot change its member:
 * a merge closes it, and what carries on is a copy on another row. So each part
 * says which account it is about and where and when it was written, and every
 * copy says the same. An undone merge reads the account (`returnFollowUps` in
 * the engine), and an erasure the other two.
 */
import { type SQL, sql } from 'drizzle-orm';
import { type ErasureScope, scopeOverlaps } from './erasure-subjects.js';
import {
  auditEvents,
  type FollowUp,
  type FollowUpPart,
  segmentMemberships,
} from './schema/index.js';
import type { TenantTx } from './tenant.js';

export const FOLLOW_UP_KINDS = ['status', 'snooze'] as const;
export type FollowUpKind = (typeof FOLLOW_UP_KINDS)[number];

/**
 * When the status or the snooze that the membership `sm` has was written on it.
 * Null when no edit is on record: it can be from any time that it was open.
 * `sure` does not take an edit of the other one for want of a better.
 */
export const followUpWritten = (kind: FollowUpKind, sure = false): SQL => {
  // An edit of the snooze alone names the status too, and the other way round.
  // One that an erasure has emptied can have been of either.
  const other = sql`((a.before ->> 'status' is not distinct from a.after ->> 'status'
      and a.before ->> 'snoozedUntil' is distinct from a.after ->> 'snoozedUntil') is true)`;
  const same = sql`(a.before ->> 'snoozedUntil' is not distinct from a.after ->> 'snoozedUntil'
      and a.after is not null)`;
  const latest = sql`max(a.created_at) filter (where not ${kind === 'status' ? other : same})`;
  return sql`(select ${sure ? latest : sql`coalesce(${latest}, max(a.created_at))`}
    from ${auditEvents} a
    where a.action = 'segment.member_status_changed'
      and a.subjects ->> 'segmentId' = sm.segment_id::text
      and a.subjects ->> 'memberId' = sm.member_id::text
      and a.created_at >= sm.entered_at
      and (sm.left_at is null or a.created_at <= sm.left_at))`;
};

/**
 * `follow_up` for the open membership `sm`, which a merge into `to` is about to
 * close: what somebody chose for its person waits. The filter sets an automatic
 * status again by itself.
 */
export const waitingFollowUp = (from: string, account: SQL, now: Date): SQL => {
  const part = (kind: FollowUpKind, chosen: SQL) => {
    const written = followUpWritten(kind);
    return sql`case when ${chosen} then jsonb_build_object(${kind}::text, coalesce(sm.follow_up -> ${kind}::text,
      (select jsonb_strip_nulls(jsonb_build_object('account', ${account}, 'member', ${from}::text,
        'at', coalesce(w.at, sm.entered_at),
        'until', case when w.at is null then ${now}::timestamptz end)) from (select ${written} as at) w))
      || '{"waits": true}'::jsonb) else '{}'::jsonb end`;
  };
  return sql`nullif(${part('status', sql`sm.status is not null and sm.set_by_type in ('user', 'api', 'operator')`)}
    || ${part('snooze', sql`sm.snoozed_until is not null`)}, '{}'::jsonb)`;
};

/**
 * Whether what was written there and then is about the erased person. Of a member
 * that is no more, the times that it held the person count, not its whole life:
 * the text can be on another member now, or wait for one.
 */
export function followUpCovered(
  scope: ErasureScope,
  part: Pick<FollowUpPart, 'member' | 'at' | 'until'>,
): boolean {
  const windows = scope.recorded?.get(part.member) ?? scope.windows;
  return scopeOverlaps(
    { windows },
    part.member,
    new Date(part.at),
    new Date(part.until ?? part.at),
  );
}

/**
 * Clear every status and snooze that was written about the person, on whichever
 * member a merge or an undo has put it. Its text can be on the member's explicit
 * membership as well, when somebody added them by hand since.
 */
export async function clearFollowUps(tx: TenantTx, scope: ErasureScope): Promise<void> {
  const members = [
    ...new Set([...scope.windows.map((w) => w.memberId), ...(scope.recorded?.keys() ?? [])]),
  ];
  if (members.length === 0) return;
  const { rows } = await tx.execute<{ id: string; follow_up: FollowUp }>(sql`
    select sm.id, sm.follow_up from ${segmentMemberships} sm
    where sm.follow_up is not null
      and (sm.follow_up -> 'status' ->> 'member' = any(${sql.param(members)}::text[])
        or sm.follow_up -> 'snooze' ->> 'member' = any(${sql.param(members)}::text[]))`);
  await dropFollowUps(
    tx,
    rows.flatMap((r) => {
      const gone = (kind: FollowUpKind) => {
        const part = r.follow_up[kind];
        return part !== undefined && followUpCovered(scope, part);
      };
      const [status, snooze] = [gone('status'), gone('snooze')];
      return status || snooze ? [{ id: r.id, status, snooze }] : [];
    }),
  );
}

/** Take the status or the snooze off these memberships, open or closed. */
export async function dropFollowUps(
  tx: TenantTx,
  gone: readonly { id: string; status: boolean; snooze: boolean }[],
): Promise<void> {
  if (gone.length === 0) return;
  const list = sql`jsonb_to_recordset(${JSON.stringify(gone)}::jsonb) as g(id uuid, status boolean, snooze boolean)`;
  await tx.execute(sql`
    update segment_members em set
      status = case when g.status and em.status is not distinct from sm.status then null else em.status end,
      set_by_type = case when g.status and em.status is not distinct from sm.status then null else em.set_by_type end,
      set_by_id = case when g.status and em.status is not distinct from sm.status then null else em.set_by_id end,
      snoozed_until = case when g.snooze and em.snoozed_until is not distinct from sm.snoozed_until
        then null else em.snoozed_until end
    from ${list} join segment_memberships sm on sm.id = g.id
    where sm.left_at is null and em.segment_id = sm.segment_id and em.member_id = sm.member_id
      and em.set_by_type is not distinct from sm.set_by_type and em.set_by_id is not distinct from sm.set_by_id`);
  await tx.execute(sql`
    update segment_memberships sm set
      status = case when g.status then null else sm.status end,
      set_by_type = case when g.status then null else sm.set_by_type end,
      set_by_id = case when g.status then null else sm.set_by_id end,
      snoozed_until = case when g.snooze then null else sm.snoozed_until end
    from ${list} where sm.id = g.id`);
}
