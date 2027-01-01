/**
 * Whose the status and the snooze of a segment membership are, once a merge or
 * an undo has touched them (`follow_up`, ADR 0023). A row that somebody added by
 * hand has the same, when it took them over from the filter's.
 *
 * A status on a filter's membership is on a row that cannot change its member:
 * a merge closes it, and what carries on is a copy on another row. So each part
 * says which account it is about and where and when it was written, and every
 * copy says the same. An undone merge reads the account (`returnFollowUps` in
 * the engine), and an erasure the other two.
 */
import { type SQL, sql } from 'drizzle-orm';
import { type ErasureScope, identityWindows, scopeOverlaps } from './erasure-subjects.js';
import {
  auditEvents,
  type FollowUp,
  type FollowUpPart,
  segmentMembers,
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

/** The members that an account has been on, and when. */
export type AccountPaths = {
  account: string;
  member: string;
  since: Date | null;
  until: Date | null;
}[];

/** Where these accounts have been, for `followUpOfExplicit`. */
export async function accountPaths(
  tx: TenantTx,
  accounts: readonly (string | null)[],
): Promise<AccountPaths> {
  const ids = [...new Set(accounts.filter((a) => a !== null))];
  return (await identityWindows(tx, ids)).map((w) => ({
    account: w.identityId,
    member: w.memberId,
    since: w.from,
    until: w.to,
  }));
}

/**
 * `follow_up` for the membership by hand `row` (an alias, or a record with the
 * same columns), also where it says nothing because the row itself is about
 * another account than the member's. For a status or a snooze that leaves it.
 * `paths` are those of the rows' accounts: the row goes where its account goes,
 * and somebody can have written the status on any member along the way.
 * A snooze says so itself now (`setSegmentMemberStatus`). For an older
 * one this is the best guess, when several people had the same day.
 */
export const followUpOfExplicit = (row: 'em' | 'l' | 'r', now: Date, paths: AccountPaths): SQL => {
  const r = sql.raw(row);
  const members = sql.param([...new Set(paths.map((p) => p.member))]);
  const part = (kind: FollowUpKind, chosen: SQL, value: SQL, field: string) => sql`
    case when ${chosen} and not coalesce(${r}.follow_up ? ${kind}::text, false) then (
      select jsonb_build_object(${kind}::text, jsonb_strip_nulls(jsonb_build_object(
        'account', ${r}.origin_identity_id,
        'member', coalesce(w.member, ${r}.origin_member_id::text, ${r}.member_id::text),
        'at', coalesce(w.at, ${r}.created_at),
        'until', case when w.at is null then ${now}::timestamptz end)))
      from (select 1) one left join lateral (
        select a.subjects ->> 'memberId' as member, a.created_at as at from ${auditEvents} a
        where a.action = 'segment.member_status_changed'
          and a.subjects ->> 'segmentId' = ${r}.segment_id::text
          and a.subjects ->> 'memberId' = any(${members}::text[])
          and exists (select 1 from jsonb_to_recordset(${JSON.stringify(paths)}::jsonb)
              as o(account uuid, member text, since timestamptz, until timestamptz)
            where o.account = ${r}.origin_identity_id and o.member = a.subjects ->> 'memberId'
              and (o.since is null or a.created_at >= o.since)
              and (o.until is null or a.created_at <= o.until))
          and a.before ->> ${field}::text is distinct from a.after ->> ${field}::text
          and ${value}
        -- While the row waited behind another one, an edit there was about that one.
        -- One that somebody changed again there is not what the row has now.
        order by ((a.subjects ->> 'memberId' = ${r}.origin_member_id::text or exists (
              select 1 from members h where h.id = (a.subjects ->> 'memberId')::uuid
                and h.anchor_identity_id = ${r}.origin_identity_id))
            and not exists (select 1 from ${auditEvents} n
              where n.action = 'segment.member_status_changed'
                and n.subjects ->> 'segmentId' = ${r}.segment_id::text
                and n.subjects ->> 'memberId' = a.subjects ->> 'memberId'
                and n.created_at > a.created_at
                and n.before ->> ${field}::text is distinct from n.after ->> ${field}::text))
            is true desc,
          a.created_at desc limit 1) w on true
    ) else '{}'::jsonb end`;
  return sql`case when ${r}.origin_identity_id is null or ${r}.origin_identity_id =
      (select anchor_identity_id from members where id = ${r}.member_id) then ${r}.follow_up
    else nullif(coalesce(${r}.follow_up, '{}'::jsonb)
      || ${part(
        'status',
        sql`${r}.status is not null and ${r}.set_by_type in ('user', 'api', 'operator')`,
        sql`a.after ->> 'status' = ${r}.status`,
        'status',
      )}
      || ${part(
        'snooze',
        sql`${r}.snoozed_until is not null`,
        sql`(a.after ->> 'snoozedUntil')::timestamptz = ${r}.snoozed_until`,
        'snoozedUntil',
      )}, '{}'::jsonb) end`;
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
 * A row that has a status and a snooze: a membership by its id, one that somebody
 * added by hand by its segment and member, or one of those that waits behind
 * another (`label_duplicates`) by its id.
 */
export type FollowUpPlace =
  | { place: 'membership' | 'waiting'; id: string }
  | { place: 'explicit'; segment: string; member: string };

/**
 * Clear every status and snooze that was written about the person, on whichever
 * member a merge or an undo has put it.
 */
export async function clearFollowUps(tx: TenantTx, scope: ErasureScope): Promise<void> {
  const members = [
    ...new Set([...scope.windows.map((w) => w.memberId), ...(scope.recorded?.keys() ?? [])]),
  ];
  if (members.length === 0) return;
  const about = (followUp: SQL) => sql`(
    ${followUp} -> 'status' ->> 'member' = any(${sql.param(members)}::text[])
    or ${followUp} -> 'snooze' ->> 'member' = any(${sql.param(members)}::text[]))`;
  const { rows } = await tx.execute<{
    place: FollowUpPlace['place'];
    id: string | null;
    segment: string;
    member: string;
    follow_up: FollowUp;
  }>(sql`
    select 'membership' as place, id, segment_id as segment, member_id as member, follow_up
    from ${segmentMemberships} where follow_up is not null and ${about(sql`follow_up`)}
    union all
    select 'explicit', null, segment_id, member_id, follow_up
    from ${segmentMembers} where follow_up is not null and ${about(sql`follow_up`)}
    union all
    select 'waiting', id, segment_id, member_id, label -> 'follow_up'
    from label_duplicates where segment_id is not null and ${about(sql`label -> 'follow_up'`)}`);
  await dropFollowUps(
    tx,
    rows.flatMap((r) => {
      const gone = (kind: FollowUpKind) => {
        const part = r.follow_up[kind];
        return part !== undefined && followUpCovered(scope, part);
      };
      const [status, snooze] = [gone('status'), gone('snooze')];
      return status || snooze ? [{ ...(r as FollowUpPlace), status, snooze }] : [];
    }),
  );
}

/** Take the status or the snooze off these rows. */
export async function dropFollowUps(
  tx: TenantTx,
  gone: readonly (FollowUpPlace & { status: boolean; snooze: boolean })[],
): Promise<void> {
  const of = (place: FollowUpPlace['place']) => {
    const rows = gone.filter((g) => g.place === place);
    return rows.length === 0
      ? null
      : sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as g(id uuid, segment uuid, member uuid, status boolean, snooze boolean)`;
  };
  // The part of `follow_up` goes with it, by the trigger.
  const cleared = sql.raw(`
    status = case when g.status then null else t.status end,
    set_by_type = case when g.status then null else t.set_by_type end,
    set_by_id = case when g.status then null else t.set_by_id end,
    snoozed_until = case when g.snooze then null else t.snoozed_until end`);
  const memberships = of('membership');
  if (memberships)
    await tx.execute(sql`
      update ${segmentMemberships} t set ${cleared} from ${memberships} where t.id = g.id`);
  const explicit = of('explicit');
  if (explicit)
    await tx.execute(sql`
      update ${segmentMembers} t set ${cleared} from ${explicit}
      where t.segment_id = g.segment and t.member_id = g.member`);
  const waiting = of('waiting');
  if (waiting)
    await tx.execute(sql`
      update label_duplicates t set label = t.label
        || case when g.status then '{"status": null, "set_by_type": null, "set_by_id": null}'::jsonb else '{}'::jsonb end
        || case when g.snooze then '{"snoozed_until": null}'::jsonb else '{}'::jsonb end
        || jsonb_build_object('follow_up', (t.label -> 'follow_up')
          - case when g.status then 'status' else '' end - case when g.snooze then 'snooze' else '' end)
      from ${waiting} where t.id = g.id`);
}
