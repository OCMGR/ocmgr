import type { Actor } from '@ocmgr/core';
import {
  accountPaths,
  clockNow,
  followUpOfExplicit,
  inSet,
  lockWorkspace,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { erasedGuard, notErasureTombstoneSql } from './erasedGuard.js';
import { BulkLimitError, SegmentNotFoundError } from './errors.js';
import { actorColumns } from './label-helpers.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { resolveMemberIds } from './member-resolution.js';
import type { MemberFilters } from './query.js';
import { type SegmentDefinition, segmentPredicate } from './segment-filter.js';
import {
  closeMemberships,
  evaluateSegmentsFor,
  materialiseSegment,
  openExplicitMemberships,
  recoverBrokenSegments,
  segmentMembershipCounts,
} from './segment-membership.js';
import { type SegmentReadDetails, segmentReadDetails } from './segment-read-details.js';
import {
  type CreateSegmentInput,
  findSegmentRow,
  getSegment,
  type SegmentView,
  segmentView,
  storeSegment,
  storeSegmentUpdate,
} from './segment-store.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

export type { CreateSegmentInput } from './segment-store.js';

const { auditEvents, segmentMembers, segmentMemberships, members, memberProfiles } = schema;

export async function createSegment(
  tx: TenantTx,
  input: CreateSegmentInput,
): Promise<SegmentView & { created: boolean }> {
  const row = await storeSegment(tx, input);
  if (row.existing) return { ...row.existing, created: false };
  /*
   * And walked, here, in the transaction that created it.
   * A saved filter whose membership is empty until the hourly sweep is not a
   * stale cache, it is a wrong answer to the first question anybody asks after
   * saving one. `materialiseSegment` defers on a community too large to walk
   * inline, and then `evaluated_at` stays null to say so.
   */
  await materialiseSegment(tx, row.id, { by: 'segment.created' });
  // A filter elsewhere that names this one may compile now.
  await recoverBrokenSegments(tx);
  return { ...(await getSegment(tx, row.id)), created: true };
}
export async function updateSegment(
  tx: TenantTx,
  input: Parameters<typeof storeSegmentUpdate>[1],
): Promise<SegmentView> {
  const row = await storeSegmentUpdate(tx, input);
  /*
   * Any save is a moment to notice a filter compiles again: this segment's own,
   * re-saved unchanged once what it names was fixed, and those of the segments
   * that name this one.
   */
  const recovered = await recoverBrokenSegments(tx);
  // The new definition, walked now for the same reason `createSegment` walks a
  // new one — or deferred, leaving the null `evaluated_at` set just above. A
  // segment that has just come back was walked by `recoverBrokenSegments`.
  if (row.changedDefinition && !recovered.includes(row.id))
    await materialiseSegment(tx, row.id, { by: 'segment.updated' });
  return getSegment(tx, row.id);
}
export interface AddToSegmentResult {
  segmentId: string;
  name: string;
  added: number;
  /** Members that were already in it. */
  alreadyPresent: number;
  memberIds: string[];
}

/**
 * Add members to a segment explicitly.
 *
 * Explicit membership is not the same thing as the saved filter, and a segment
 * keeps both: `POST /community/v1/segments/{id}` hands us a person by email or
 * social handle, which no filter expresses, and losing them at the next
 * evaluation would make the endpoint a no-op with a 200.
 */
export async function addToSegment(
  tx: TenantTx,
  input: { segment: string; memberIds: readonly string[]; actor?: Actor },
): Promise<AddToSegmentResult> {
  await lockWorkspace(tx, 'exclusive', 'segment.add');
  const row = await findSegmentRow(tx, input.segment);
  if (row === undefined) throw new SegmentNotFoundError(input.segment);
  // One hop-at-a-time walk for the whole batch avoids a per-member round trip
  // on the bulk endpoint `POST /community/v1/segments/{id}`.
  const resolved = await resolveMemberIds(tx, input.memberIds);
  const unique = [...new Set(input.memberIds.map((id) => resolved.get(id) as string))];
  await erasedGuard(tx, unique);
  /** Only the members the insert actually added; a re-add announces nothing. */
  const changed: string[] = [];
  let added = 0;
  for (const slice of chunk(unique)) {
    if (slice.length === 0) continue;
    const inserted = await tx
      .insert(segmentMembers)
      .values(
        slice.map((memberId) => ({
          segmentId: row.id,
          memberId,
          ...actorColumns(input.actor),
        })),
      )
      .onConflictDoNothing()
      .returning({ memberId: segmentMembers.memberId });
    added += inserted.length;
    for (const r of inserted) changed.push(r.memberId);
  }
  /*
   * The same fact in the shape that can answer "since when".
   * `segment_members` stays the source of truth for who was added by hand;
   * `segment_memberships` mirrors it as rows of kind `explicit`, written here
   * so the two cannot be out of step by more than a transaction.
   */
  const now = await clockNow(tx);
  await openExplicitMemberships(
    tx,
    row.id,
    changed,
    now,
    'segment.added',
    'exclusive',
    row.definition,
  );
  await auditSegmentMembers(tx, 'segment.member_added', row, changed, input.actor, now);
  /*
   * A filter may name another segment, so being put in this one can move
   * somebody in or out of a *different* one. Evaluating the members that
   * actually changed against every live filter is the cheap way to be right
   * about that without this file knowing anything about the filter language:
   * segments that name no other segment simply find nothing to do.
   */
  await evaluateSegmentsFor(tx, changed, { now, by: 'segment.added' });
  return {
    segmentId: row.id,
    name: row.name,
    added,
    alreadyPresent: unique.length - added,
    memberIds: unique,
  };
}

/**
 * One audit row per member an explicit add or remove actually moved (ADR 0036).
 *
 * A bulk action from the action bar needs an explicit audit trail naming the
 * actor and every affected person. A re-add that changes nothing writes
 * nothing, for the reason the events hook does not announce one.
 */
async function auditSegmentMembers(
  tx: TenantTx,
  action: 'segment.member_added' | 'segment.member_removed',
  segment: { id: string; name: string },
  memberIds: readonly string[],
  actor: Actor | undefined,
  now: Date,
): Promise<void> {
  const who: Actor = actor ?? { type: 'user' };
  for (const slice of chunk([...memberIds])) {
    if (slice.length === 0) continue;
    await tx.insert(auditEvents).values(
      slice.map((memberId) => ({
        actorType: who.type,
        actorId: who.id ?? null,
        action,
        subjects: { memberId, segmentId: segment.id, name: segment.name },
        createdAt: now,
      })),
    );
  }
}

/** Server-selected import set, bounded like the Members screen's select-all. */
export async function addCsvToSegment(
  tx: TenantTx,
  input: { segment: string; connectionId: string; actor?: Actor },
) {
  await lockWorkspace(tx, 'exclusive', 'segment.csv');
  const [connection] = await tx
    .select({ kind: schema.connections.kind })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.connectionId));
  z.literal('csv', { error: 'Choose a CSV connection in this workspace.' }).parse(connection?.kind);
  const rows = (
    await tx.execute<{ member_id: string }>(sql`
    select distinct i.member_id from ${schema.identities} i join ${members} m on m.id = i.member_id
    where i.connection_id = ${input.connectionId}::uuid and m.status = 'active'
      and ${notErasureTombstoneSql(sql`m.id`)}
    order by i.member_id limit 10001
  `)
  ).rows;
  /*
   * The caller names a connection; this query stops at the first person past
   * the cap. Report the bound rather than presenting it as an exact count.
   */
  if (rows.length > 10000)
    throw new BulkLimitError(
      rows.length,
      10000,
      'CSV add to segment',
      'This CSV connection has more than 10,000 people in it, and adding a connection to a segment takes at most 10,000. Import the file as smaller CSV connections, or add the people from the Members table in chunks.',
    );
  return addToSegment(tx, {
    segment: input.segment,
    memberIds: rows.map((r) => r.member_id),
    ...(input.actor === undefined ? {} : { actor: input.actor }),
  });
}

export async function removeFromSegment(
  tx: TenantTx,
  input: { segment: string; memberIds: readonly string[]; actor?: Actor },
): Promise<{
  segmentId: string;
  name: string;
  removed: number;
  stillMatched: string[];
  notMember: string[];
}> {
  await lockWorkspace(tx, 'exclusive', 'segment.remove');
  const row = await findSegmentRow(tx, input.segment);
  if (row === undefined) throw new SegmentNotFoundError(input.segment);
  const resolved = await resolveMemberIds(tx, input.memberIds);
  // Preserve the hand-held status before removing its explicit reason, and whose
  // it is: the row can have come with another person.
  const now = await clockNow(tx);
  const requestedIds = [...new Set(resolved.values())];
  for (const slice of chunk(requestedIds)) {
    if (!slice.length) continue;
    const others = await tx.execute<{ account: string }>(sql`
      select distinct em.origin_identity_id as account from segment_members em
      join members m on m.id = em.member_id
      where em.segment_id = ${row.id}::uuid and ${inArray(sql`em.member_id`, slice)}
        and em.origin_identity_id <> m.anchor_identity_id`);
    const paths = await accountPaths(
      tx,
      others.rows.map((r) => r.account),
    );
    // Each membership looks its own row up. Joined, a planner whose statistics
    // are older than the segment's last large add compares every pair.
    const held = sql`from segment_members em where em.workspace_id = ${segmentMemberships.workspaceId}
      and em.segment_id = ${segmentMemberships.segmentId} and em.member_id = ${segmentMemberships.memberId}`;
    await tx.execute(sql`update ${segmentMemberships}
      set (status, set_by_type, set_by_id, snoozed_until, follow_up) =
        (select em.status, em.set_by_type, em.set_by_id, em.snoozed_until,
          ${followUpOfExplicit('em', now, paths)} ${held})
      where ${segmentMemberships.segmentId} = ${row.id}::uuid and ${segmentMemberships.leftAt} is null
        and ${inSet(segmentMemberships.memberId, slice, 'uuid')} and exists (select ${held} offset 0)`);
  }
  const removedIds: string[] = [];
  let removed = 0;
  for (const slice of chunk([...new Set(resolved.values())])) {
    if (slice.length === 0) continue;
    const rows = await tx
      .delete(segmentMembers)
      .where(and(eq(segmentMembers.segmentId, row.id), inArray(segmentMembers.memberId, slice)))
      .returning({ memberId: segmentMembers.memberId });
    removed += rows.length;
    for (const r of rows) removedIds.push(r.memberId);
  }
  const predicate = await segmentPredicate(tx, row.definition ?? {});
  const retained =
    predicate === null || !removedIds.length
      ? []
      : (
          await tx.execute<{ member_id: string }>(sql`select m.id as member_id from members m
      left join member_profiles p on p.member_id = m.id
      where ${inArray(sql`m.id`, removedIds)} and ${predicate}`)
        ).rows.map((r) => r.member_id);
  if (retained.length)
    await tx.execute(sql`update segment_memberships set kind = 'filter'
    where segment_id = ${row.id}::uuid and left_at is null and ${inArray(sql`member_id`, retained)}`);
  await closeMemberships(
    tx,
    row.id,
    removedIds.filter((id) => !retained.includes(id)),
    now,
    'segment.removed',
  );
  await auditSegmentMembers(tx, 'segment.member_removed', row, removedIds, input.actor, now);
  /*
   * Removing an explicit add does not mean the person is out: the segment's own
   * filter may still match them, preserving the same membership. Segments
   * that name this one also need to re-evaluate after the manual reason changes.
   */
  await evaluateSegmentsFor(tx, removedIds, { now, by: 'segment.removed' });
  const requested = [...new Set(resolved.values())];
  const stillMatched =
    requested.length === 0
      ? []
      : (
          await tx.execute<{ member_id: string }>(sql`
    select member_id from segment_memberships where segment_id = ${row.id}::uuid
      and member_id in (${sql.join(
        requested.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}) and left_at is null
    order by member_id
  `)
        ).rows.map((r) => r.member_id);
  const remaining = new Set(stillMatched);
  const removedSet = new Set(removedIds);
  return {
    segmentId: row.id,
    name: row.name,
    removed,
    stillMatched,
    notMember: requested.filter((id) => !remaining.has(id) && !removedSet.has(id)),
  };
}

export interface SegmentStatus extends SegmentView, SegmentReadDetails {
  noteCount: number;
  statusCounts: Record<string, number>;
  snoozedCount: number;
  teamExcluded: number;
  /**
   * Members in the segment now, from `segment_memberships`.
   *
   * The materialised count rather than the filter re-run, and the difference is
   * the point: this is the number the events fired on and the number the member
   * page agrees with. `evaluatedAt` says how old it is, which a count computed
   * on the spot could never say.
   */
  memberCount: number;
  /** How many of those came from the filter rather than an explicit add. */
  filterCount: number;
  /** The saved filter no longer compiles: see `SegmentCounts.broken`. */
  broken?: true;
  /** When `refreshSegment` last walked the whole community. Absent until it has. */
  evaluatedAt?: string;
  enteredLast7d: number;
  leftLast7d: number;
}

/** Every member of a segment: the explicit list unioned with the saved filter. */
export async function segmentMemberIds(tx: TenantTx, segment: string): Promise<string[]> {
  const row = await findSegmentRow(tx, segment);
  if (row === undefined) throw new SegmentNotFoundError(segment);
  return resolveSegmentMembers(tx, row.id, row.definition ?? {});
}

export async function resolveSegmentMembers(
  tx: TenantTx,
  segmentId: string,
  definition: SegmentDefinition,
): Promise<string[]> {
  const explicit = (
    await tx
      .select({ memberId: segmentMembers.memberId })
      .from(segmentMembers)
      .where(eq(segmentMembers.segmentId, segmentId))
  ).map((r) => r.memberId);
  /*
   * The filter half goes through `segmentPredicate`, which is the one compiler
   * (ADR 0025). It is what `/api/v2`'s counts and page compile too, so a
   * segment's `memberCount` and the people it lists cannot come from two
   * different readings of the same definition.
   */
  const predicate = await segmentPredicate(tx, definition);
  // A new tenant can be estimated at one row, turning this whole-tenant join
  // into a profile scan per member. Retain healthy filter-first/hash plans;
  // use composite lookups only after bounded evidence of that underestimate.
  const boundedProfiles = predicate !== null && (await needsBoundedMemberLookup(tx));
  const profiles = boundedProfiles
    ? sql`left join lateral (
        select p.* from ${memberProfiles} p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
      ) p on true`
    : sql`left join ${memberProfiles} p on p.member_id = m.id`;
  const filtered =
    predicate === null
      ? []
      : (
          await tx.execute<{ member_id: string }>(sql`
            select m.id as member_id
            from ${members} m
            ${profiles}
            where ${predicate}
            order by m.created_at, m.id
          `)
        ).rows.map((r) => r.member_id);
  return [...new Set([...explicit, ...filtered])];
}

/**
 * A definition's **legacy** keys as the search vocabulary, or `null` when it
 * carries none of them.
 *
 * `segmentPredicate` defines membership (ADR 0025), and `legacyToFilter`
 * maps the legacy keys to conditions tested against `memberFilters`. This
 * function projects onto `MemberFilters` for callers that speak that
 * vocabulary — `searchMembers`' own options and the CLI flags that build a
 * definition — so `{company: "acme"}` can be shown as a runnable search.
 *
 * A definition's `filter` is deliberately absent from the result: the filter
 * language says things `MemberFilters` cannot, and half-answering would be a
 * segment whose count and contents disagree. Anything deciding membership calls
 * `segmentPredicate`.
 *
 * `null` rather than an empty object, for the reason `segmentPredicate` gives
 * at length: `memberFilters({})` selects *everybody*, so "there is no filter"
 * has to be a value a caller cannot mistake for "the filter matched nothing".
 */
export function segmentDefinitionFilters(
  definition: SegmentDefinition | null | undefined,
): (MemberFilters & { query?: string }) | null {
  const d = definition ?? {};
  const filters = {
    ...(d.query !== undefined ? { query: d.query } : {}),
    ...(d.source !== undefined ? { source: d.source } : {}),
    ...(d.company !== undefined ? { company: d.company } : {}),
    ...(d.activeSince !== undefined ? { seenSince: d.activeSince } : {}),
    ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
  };
  return Object.keys(filters).length === 0 ? null : filters;
}

export async function segmentStatus(tx: TenantTx, segment: string): Promise<SegmentStatus> {
  const row = await findSegmentRow(tx, segment);
  if (row === undefined) throw new SegmentNotFoundError(segment);
  const view = segmentView(row);
  const counts = await segmentMembershipCounts(tx, row.id);
  const details = await segmentReadDetails(tx, [{ ...view, memberCount: counts.memberCount }]);
  const detail = details.get(row.id);
  if (!detail) throw new Error('segment read details missing');
  const settings = await getWorkspaceSettings(tx);
  const statusRows = (
    await tx.execute<{ status: string | null; visible: number; snoozed: number }>(sql`
    select case when e.member_id is not null then e.status else m.status end as status,
      count(*) filter (where coalesce(case when e.member_id is not null then e.snoozed_until else m.snoozed_until end, '-infinity'::timestamptz) <= now())::int as visible,
      count(*) filter (where case when e.member_id is not null then e.snoozed_until else m.snoozed_until end > now())::int as snoozed
    from segment_memberships m left join lateral (
      -- Kept apart from the join: until a large add reaches the statistics, a
      -- planner expects one row on each side and compares every pair.
      select * from segment_members e where e.workspace_id = m.workspace_id
        and e.segment_id = m.segment_id and e.member_id = m.member_id offset 0
    ) e on true
    where m.segment_id = ${row.id}::uuid and m.left_at is null
      and not ${isOutsideCommunitySetSql(settings, sql`m.member_id`)}
    group by 1
  `)
  ).rows;
  const statusCounts: Record<string, number> = Object.fromEntries(
    view.statuses.map((s) => [s.key, 0]),
  );
  for (const row of statusRows) if (row.status !== null) statusCounts[row.status] = row.visible;

  const [notes] = (
    await tx.execute<{ count: number }>(sql`select count(*)::int as count from notes
    where segment_id = ${row.id}::uuid and redacted_at is null and deleted_at is null`)
  ).rows;
  return {
    noteCount: notes?.count ?? 0,
    ...view,
    ...detail,
    statusCounts,
    snoozedCount: statusRows.reduce((n, row) => n + row.snoozed, 0),
    teamExcluded: counts.teamExcluded,
    // Counts and progress must share a statement snapshot under READ COMMITTED.
    refresh: counts.refresh,
    memberCount: counts.memberCount,
    filterCount: Math.max(counts.memberCount - view.explicitCount, 0),
    ...(counts.broken ? { broken: true as const } : {}),
    ...(counts.evaluatedAt !== undefined ? { evaluatedAt: counts.evaluatedAt } : {}),
    enteredLast7d: counts.enteredLast7d,
    leftLast7d: counts.leftLast7d,
  };
}

export {
  canonicalJson,
  findSegmentRow,
  getSegment,
  type ListSegmentsResult,
  listSegments,
  type SegmentCounts,
  type SegmentListEntry,
  type SegmentRow,
  type SegmentView,
  segmentView,
} from './segment-store.js';
