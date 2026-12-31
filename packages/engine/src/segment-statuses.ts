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

/** Only a new match in the merge's own evaluation can inherit follow-up.
 * Existing memberships win, and later re-entry starts fresh. Re-evaluate
 * automatic choices from the combined profile even when carrying a snooze. */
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
  await tx.execute(sql`
    update segment_memberships dst set
      status = case when ${manual} then src.status end,
      set_by_type = case when ${manual} then src.set_by_type end,
      set_by_id = case when ${manual} then src.set_by_id end,
      snoozed_until = src.snoozed_until
    from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as pair(source uuid, target uuid)
    join segment_memberships src on src.id = pair.source
    where dst.id = pair.target and dst.segment_id = src.segment_id and dst.left_at is null
      and src.left_reason->>'by' = 'merged' and src.kind = 'filter' and dst.kind = 'filter'
  `);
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
  now: Date,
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
        createdAt: now,
      })),
    );
}
