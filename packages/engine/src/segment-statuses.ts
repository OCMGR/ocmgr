import { parseSegmentFilter } from '@ocmgr/core';
import { type MergedSegmentChange, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { segmentPredicate } from './segment-filter.js';
import type { MembershipMove } from './segment-transition-details.js';

/** Per segment, map a survivor to the exact filter membership closed by this merge. */
export type MergeFollowUps = ReadonlyMap<string, ReadonlyMap<string, string>>;

export function mergeFollowUps(
  changes: readonly MergedSegmentChange[],
  merges: readonly { survivor: string; loser: string }[] = [],
): MergeFollowUps {
  const result = new Map<string, Map<string, string>>();
  // Several links in a single pass can absorb an intermediate survivor.
  const final = new Map<string, string>();
  if (!changes.some((change) => change.followUpFor)) return result;
  for (const { survivor, loser } of [...merges].reverse())
    final.set(loser, final.get(survivor) ?? survivor);
  for (const { segmentId, membershipId, followUpFor } of changes) {
    if (!followUpFor) continue;
    const target = final.get(followUpFor) ?? followUpFor;
    const transfers = result.get(segmentId) ?? new Map<string, string>();
    if (!transfers.has(target)) transfers.set(target, membershipId);
    result.set(segmentId, transfers);
  }
  return result;
}

/** Both sets, the first one first: one undo can take members apart and join others. */
export function joinFollowUps(first: MergeFollowUps, second: MergeFollowUps): MergeFollowUps {
  if (!first.size) return second;
  const result = new Map(first);
  for (const [segmentId, transfers] of second)
    result.set(segmentId, new Map([...transfers, ...(first.get(segmentId) ?? [])]));
  return result;
}

/** Only a new match in the merge's own evaluation can inherit follow-up.
 * Existing memberships win, and later re-entry starts fresh. Re-evaluate
 * automatic choices from the combined profile even when carrying a snooze.
 * The membership that somebody wrote it on keeps where it went (`follow_up_to`),
 * so that an undone merge can take it back (`returnFollowUps`). */
export async function carryFilterFollowUp(
  tx: TenantTx,
  transfers: ReadonlyMap<string, string>,
  rows: readonly MembershipMove[],
) {
  const pairs = rows.flatMap((row) => {
    const source = transfers.get(row.member_id);
    return source && row.direction === 'entered' ? [{ source, target: row.id }] : [];
  });
  if (!pairs.length) return;
  const manual = sql`src.set_by_type in ('user','operator','api')`;
  const joined = sql`jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as pair(source uuid, target uuid)
    join segment_memberships src on src.id = pair.source`;
  const carried = (
    await tx.execute<{ source: string }>(sql`
    update segment_memberships dst set
      status = case when ${manual} then src.status end,
      set_by_type = case when ${manual} then src.set_by_type end,
      set_by_id = case when ${manual} then src.set_by_id end,
      snoozed_until = src.snoozed_until
    from ${joined}
    where dst.id = pair.target and dst.segment_id = src.segment_id and dst.left_at is null
      and src.left_reason->>'by' = 'merged' and src.kind = 'filter' and dst.kind = 'filter'
    returning src.id as source
  `)
  ).rows.map((row) => row.source);
  // Follow-up that came to the source with an earlier merge is still about the
  // first person, when nobody changed it since.
  await tx.execute(sql`
    with recursive earlier as (
      select src.id as source, (src.entered_reason->>'follow_up')::uuid as id from ${joined}
      union
      select e.source, (r.entered_reason->>'follow_up')::uuid
      from earlier e join segment_memberships r on r.id = e.id
    ), first as (
      select distinct on (src.id) src.id as source, r.id
      from earlier e
      join segment_memberships src on src.id = e.source
      join segment_memberships r on r.id = e.id
      where r.left_reason->>'follow_up_to' = src.id::text
        and r.status is not distinct from src.status and r.set_by_type is not distinct from src.set_by_type
        and r.set_by_id is not distinct from src.set_by_id
        and r.snoozed_until is not distinct from src.snoozed_until
      order by src.id, r.left_at desc
    )
    update segment_memberships sm
    set left_reason = sm.left_reason || jsonb_build_object('follow_up_to', went.target)
    from (
      select coalesce(first.id, pair.source) as id, pair.target
      from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as pair(source uuid, target uuid)
      left join first on first.source = pair.source
      where pair.source = any(${sql.param(carried)}::uuid[])
    ) went
    where sm.id = went.id
  `);
}

/**
 * After an undone merge, take the follow-up that came with another person off
 * the members that this person is no longer on, unless somebody changed it
 * there. Returns it for the evaluation that follows: the person gets it back
 * when the filter matches them again.
 */
export async function returnFollowUps(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<MergeFollowUps> {
  const result = new Map<string, Map<string, string>>();
  if (!memberIds.length) return result;
  const manual = sql`src.set_by_type in ('user','operator','api')`;
  const same = sql`(dst.status is not distinct from w.status and dst.set_by_type is not distinct from w.set_by_type
    and dst.set_by_id is not distinct from w.set_by_id)`;
  const ids = sql`${sql.param([...memberIds])}::uuid[]`;
  const { rows } = await tx.execute<{ segment_id: string; holder: string; source: string }>(sql`
    with recursive came as (
      select dst.id, (dst.entered_reason->>'follow_up')::uuid as source
      from segment_memberships dst
      where dst.member_id = any(${ids}) and dst.entered_reason->>'follow_up' is not null
      union
      select c.id, (r.entered_reason->>'follow_up')::uuid
      from came c join segment_memberships r on r.id = c.source
    ), away as materialized (
      select dst.id, src.id as source, src.segment_id, i.member_id as holder, src.snoozed_until,
        case when ${manual} then src.status end as status,
        case when ${manual} then src.set_by_type end as set_by_type,
        case when ${manual} then src.set_by_id end as set_by_id
      from came c
      join segment_memberships dst on dst.id = c.id
      join segment_memberships src on src.id = c.source and src.left_reason->>'follow_up_to' = dst.id::text
      join members m on m.id = src.member_id
      join identities i on i.id = m.anchor_identity_id
      where i.member_id = any(${ids}) and i.member_id <> dst.member_id
    ), cleared as (
      update segment_memberships dst set
        status = case when ${same} then null else dst.status end,
        set_by_type = case when ${same} then null else dst.set_by_type end,
        set_by_id = case when ${same} then null else dst.set_by_id end,
        snoozed_until = case when dst.snoozed_until is not distinct from w.snoozed_until then null else dst.snoozed_until end
      from away w where dst.id = w.id
    )
    update segment_memberships src set left_reason = src.left_reason - 'follow_up_to'
    from away w where src.id = w.source
    returning w.segment_id, w.holder, w.source
  `);
  for (const row of rows) {
    const transfers = result.get(row.segment_id) ?? new Map<string, string>();
    transfers.set(row.holder, row.source);
    result.set(row.segment_id, transfers);
  }
  return result;
}

/** The first matching vocabulary entry wins, using the member compiler once. */
export async function compileAutomaticStatuses(
  tx: TenantTx,
  statuses: readonly { key: string; filter?: unknown }[],
): Promise<SQL | null> {
  const branches: SQL[] = [];
  for (const status of statuses) {
    if (status.filter === undefined) continue;
    const predicate = await segmentPredicate(
      tx,
      { filter: parseSegmentFilter(status.filter) },
      undefined,
      { fewMembers: true },
    );
    branches.push(sql`when ${predicate ?? sql`false`} then ${status.key}`);
  }
  return branches.length ? sql`case ${sql.join(branches, sql` `)} else null::text end` : null;
}

/** Same bounded scope after every membership diff, explicit and filter members. */
export async function applyAutomaticStatuses(
  tx: TenantTx,
  segmentId: string,
  scope: SQL,
  automatic: SQL | null,
  groupId?: string,
): Promise<void> {
  if (!automatic) return;
  const changed = (
    await tx.execute<{ member_id: string; before: string | null; status: string }>(sql`
    with candidates as materialized (
      select m.id as member_id, em.member_id is not null as explicit,
        case when em.member_id is not null then em.status else sm.status end as before,
        case when em.member_id is not null then em.set_by_type else sm.set_by_type end as owner,
        ${automatic} as status
      from (${scope}) scope
      join members m on m.id = scope.member_id and m.status = 'active'
      join segment_memberships sm on sm.member_id = m.id and sm.segment_id = ${segmentId}::uuid and sm.left_at is null
      left join segment_members em on em.member_id = m.id and em.segment_id = sm.segment_id
      -- Called only from the membership diff, with at most REFRESH_CHUNK ids.
      left join lateral (
        select p.* from member_profiles p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
      ) p on true
    ), changed as materialized (
      select * from candidates where status is not null and status is distinct from before
        and (before is null or owner is null or owner not in ('user', 'operator', 'api'))
    ), explicit_updates as (
      update segment_members em set status = c.status, set_by_type = 'system', set_by_id = null
      from changed c where c.explicit and em.segment_id = ${segmentId}::uuid and em.member_id = c.member_id
    ), filter_updates as (
      update segment_memberships sm set status = c.status, set_by_type = 'system', set_by_id = null
      from changed c where not c.explicit and sm.segment_id = ${segmentId}::uuid and sm.member_id = c.member_id and sm.left_at is null
    ) select member_id, before, status from changed
  `)
  ).rows;
  if (changed.length)
    await tx.insert(schema.auditEvents).values(
      changed.map((row) => ({
        action: 'segment.member_status_changed',
        groupId: groupId ?? null,
        actorType: 'system' as const,
        subjects: { segmentId, memberId: row.member_id },
        before: { status: row.before },
        after: { status: row.status, reason: 'filter', setByType: 'system' },
        // The time of this write, as for a status that a person sets. The transaction
        // can be older than the merge that it waited for, or that it is part of, and
        // an undone merge asks which of the two came first.
        createdAt: new Date(),
      })),
    );
}
