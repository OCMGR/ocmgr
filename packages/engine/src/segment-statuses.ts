import { parseSegmentFilter } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { segmentPredicate } from './segment-filter.js';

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
