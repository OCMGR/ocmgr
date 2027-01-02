/**
 * What happens to a member's labels when the graph moves underneath them
 * (ADR 0023).
 *
 * Tags, segment memberships and custom values hang off `members`, and members
 * are not stable: a link merges two of them, a split makes a new one. So every
 * place that repoints identities has to say what becomes of the labels, and
 * "nothing" is not an available answer — it would silently drop a customer's
 * tags on the first merge.
 *
 * Two rules, and they are asymmetric on purpose:
 *
 * - **A merge unions.** The survivor keeps what it had and gains the loser's.
 *   For a custom field both members hold, the survivor's value stands and the
 *   loser's waits behind it (`label_duplicates`) rather than going over the top
 *   of it: an automatic merge must not overwrite a value a person set.
 * - **A split gives back only what a merge carried.** Each row says which
 *   account it was written about (`label-origins.ts`), so it returns with that
 *   account. Nothing in a tag written while the
 *   accounts were together says which of them earned it, so those stay with the
 *   member that keeps its id. That is a real loss of information and it is
 *   written to the audit trail (`member.labels_not_carried`) so whoever undoes
 *   the split can see what to put back.
 *
 * This lives in `@ocmgr/db` rather than the engine because
 * `persistDelta` and `rebuildMemberCache` are both here, and a label rule that
 * only one of the two writers knew about would be a rule that holds until the
 * nightly rebuild runs.
 */
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { inChunks } from './cluster-persist.js';
import {
  type AttributedLabels,
  attributedLabels,
  statusHistory,
  WRITE_STAMP,
} from './erasure-labels.js';
import {
  type ErasureScope,
  erasureSubjects,
  identityWindows,
  scopeOverlapsWhere,
  scopeWhere,
} from './erasure-subjects.js';
import { clearFollowUps, followUpWritten, waitingFollowUp } from './follow-ups.js';
import { inSet } from './in-set.js';
import { clockNow, instantKey } from './instant.js';
import {
  type Kind,
  keepDuplicates,
  type LabelChange,
  MADE_BY_MERGE,
  originOf,
  uncoverLabels,
  writtenOn,
} from './label-origins.js';
import {
  auditEvents,
  customFields,
  memberCustomValues,
  memberTags,
  notes,
  segmentMembers,
  segmentMemberships,
  segments,
  tags,
} from './schema/index.js';
import type { TenantTx } from './tenant.js';
import { lockWorkspace, requireGraphFence } from './workspace-lock.js';

/**
 * Read/lock definitions for merge and evaluation under the common graph fence.
 * Upstream writers must take that fence before writing tags, profiles, values,
 * etc.; taking only segment row locks here cannot protect their earlier writes.
 * Definition batches use UUID order, including deleted rows that still carry
 * labels. Explicit mirror writes need only the graph fence, not another read of
 * every definition. Only bounded incremental evaluation may inherit a shared
 * fence after locking its member set. Admin/cluster callers default to exclusive.
 * Never cache ownership across savepoint rollbacks.
 */
export async function lockSegmentRows(tx: TenantTx, mode: 'exclusive' | 'held' = 'exclusive') {
  if (mode === 'held') {
    await requireGraphFence(tx, 'segment.rows');
    return tx.select().from(segments).orderBy(segments.id);
  }
  await lockWorkspace(tx, 'exclusive', 'segment.rows');
  return tx.select().from(segments).orderBy(segments.id).for('update');
}

/** A member that is being absorbed into another. */
export interface LabelMove {
  from: string;
  to: string;
  /** The account that `from` stood for, where the member does not say so. */
  origin?: string | undefined;
  /**
   * Move only these rows, by tag, segment, field and note id, rather than
   * everything on `from`: an erasure giving back the rows on the erased id
   * that were written about somebody else. They are `to`'s from now on.
   */
  only?: { tags: string[]; segments: string[]; customFields: string[]; notes: string[] };
}

/**
 * One move as `member.labels_adopted` records it: the pair, and the ids of the
 * rows it carried onto `to` — every list present, empty when it carried none of
 * that kind, which is how a reader tells this shape from the one written before
 * the lists existed. A label that `to` already had is under `after.kept`,
 * without what it said.
 */
export interface AdoptedMove {
  from: string;
  to: string;
  tags: string[];
  segments: string[];
  notes: string[];
  customFields: string[];
  /** An undone merge: these rows went back to the person they came with. */
  returned?: true;
  /** Each row says itself where it was written (`origin_member_id`). */
  tracked: true;
}

/** Actual membership transitions, not requested moves. Promotions are excluded. */
export interface MergedSegmentChange {
  membershipId: string;
  segmentId: string;
  memberId: string;
  kind: 'explicit' | 'filter' | 'both';
  direction: 'entered' | 'left';
  at: Date;
  /** Only a filter departure with follow-up to carry if this merge creates a match. */
  followUpFor?: string;
}

type MembershipRow = {
  id: string;
  segment_id: string;
  member_id: string;
  kind: 'explicit' | 'filter' | 'both';
};

export interface MergedTagChange {
  memberId: string;
  tagId: string;
  tagName: string;
  at: Date;
}

export interface AdoptedLabels {
  tagChanges: MergedTagChange[];
  /** Engine callers announce these in the transaction that moved the labels. */
  segmentChanges: MergedSegmentChange[];
  /**
   * What each move carried onto its `to`, by id, as the audit row lists it:
   * what a caller announcing the change to `to` reads.
   */
  moves: AdoptedMove[];
  tags: number;
  segments: number;
  customValues: number;
  /**
   * Custom fields the loser also held, where the survivor's value stood. Each
   * entry names the move it came from.
   */
  customValuesKept: { from: string; to: string; fieldId: string }[];
}

const empty = (): AdoptedLabels => ({
  tags: 0,
  segments: 0,
  customValues: 0,
  customValuesKept: [],
  segmentChanges: [],
  tagChanges: [],
  moves: [],
});

/**
 * Move one member's labels onto another, unioning.
 *
 * Insert-then-delete rather than update, because the destination may already
 * hold the row: `on conflict do nothing` makes "both were tagged champion" a
 * no-op instead of a primary-key violation, and the delete then clears the
 * loser either way. Both tables grant DELETE to the app role for exactly this
 * (migration 0015).
 */
export async function adoptMemberLabels(
  tx: TenantTx,
  moves: readonly LabelMove[],
  now: Date,
  options: { reason?: string; groupId?: string } = {},
): Promise<AdoptedLabels> {
  const real = moves.filter((m) => m.from !== m.to);
  const adopted = empty();
  if (real.length === 0) return adopted;

  // Definitions cannot change under either graph mode. The matcher locks both
  // members FOR UPDATE before moving their labels; no definition is written.
  await lockSegmentRows(tx, 'held');

  let notesMoved = 0;
  let duplicates = 0;
  const statusesKept: { from: string; to: string; segment_id: string }[] = [];
  /*
   * Which rows each move actually carried, by id. A label keeps
   * its `created_at` when it moves, so without this a tag that arrived on the
   * survivor with the loser cannot be told from one written on the survivor
   * before the merge. Ids only: a tag id, a segment
   * id, a note id and a custom field id are structure, never what they say.
   */
  const recorded: AdoptedMove[] = adopted.moves;
  for (const { from, to, origin: account, only } of real) {
    const move: AdoptedMove = {
      from,
      to,
      tags: [],
      segments: [],
      notes: [],
      customFields: [],
      tracked: true,
    };
    // A row that an erasure gives back is about the member that gets it.
    const origin = (column: string) =>
      only === undefined
        ? originOf(column, { from, origin: account })
        : sql`(select anchor_identity_id from members where id = ${to}::uuid)`;
    recorded.push(move);
    // A status that waits behind the account of `from`, where `from` was not in
    // the segment, waits behind nobody there: the filter has not looked yet. It
    // has to come apart from `to`.
    const further =
      only === undefined
        ? sql`with further as (
          update ${segmentMemberships} sm
          set waits_behind = (select anchor_identity_id from members where id = ${to}::uuid)
          where sm.member_id in (select id from members where merged_into = ${from}::uuid)
            and sm.follow_up is not null
            and sm.waits_behind = (select anchor_identity_id from members where id = ${from}::uuid)
            and not exists (select 1 from ${segmentMemberships} own
              where own.member_id = ${from}::uuid and own.segment_id = sm.segment_id
                and own.entered_at <= sm.left_at and (own.left_at is null or own.left_at >= sm.left_at))
        )`
        : sql``;
    // Both endpoints matter: the survivor may need its explicit membership
    // mirror repaired even when the loser has no labels. Keep this under the
    // existing locks and reread per move: an earlier move can populate either
    // endpoint, and ownership must never be cached across savepoint rollbacks.
    const [presence] = (
      await tx.execute<{ present: boolean; pending: boolean }>(sql`
        ${further}
        select exists(select 1 from ${notes} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${memberTags} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${segmentMembers} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${segmentMemberships} where member_id in (${from}::uuid, ${to}::uuid) and left_at is null)
          or exists(select 1 from ${memberCustomValues} where member_id in (${from}::uuid, ${to}::uuid)) as present,
          exists(select 1 from ${segmentMemberships} where pending_for = ${from}::uuid and left_at is not null) as pending
      `)
    ).rows;
    // Forward only the target. The original destination starts the walk
    // through intervening merges and splits when the profile job runs.
    if (only === undefined && presence?.pending)
      await tx.execute(sql`update ${segmentMemberships} set pending_for = ${to}::uuid
        where pending_for = ${from}::uuid and left_at is not null`);
    if (presence?.present === false) continue;
    /** Every row of a kind, or only the listed ids of it. */
    const among = (column: SQL, kind: keyof NonNullable<LabelMove['only']>): SQL => {
      if (only === undefined) return sql`true`;
      const ids = only[kind];
      if (ids.length === 0) return sql`false`;
      return sql`${column} = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::uuid[])`;
    };
    const movedNotes = await tx
      .update(notes)
      .set({
        memberId: to,
        originIdentityId: origin('origin_identity_id'),
        originMemberId: writtenOn('origin_member_id', from),
      })
      .where(and(eq(notes.memberId, from), among(sql`${notes.id}`, 'notes')))
      .returning({ id: notes.id });
    notesMoved += movedNotes.length;
    move.notes = movedNotes.map((n) => n.id).sort();
    // A blank filter match has no choice to protect against an incoming
    // explicit row. A deliberate clear still has a setter and must stand.
    const hasFollowUp = sql`(f.status is not null or f.set_by_type is not null or f.snoozed_until is not null)`;
    // Use the same explicit-first precedence as the status reader. A mirror
    // can still carry the status that preceded a later manual edit.
    const conflicts = await tx.execute<{ segment_id: string }>(sql`
      with effective as materialized (
        select member_id, segment_id, status from ${segmentMembers}
        where member_id in (${from}::uuid, ${to}::uuid)
        union all
        select f.member_id, f.segment_id, f.status from ${segmentMemberships} f
        where f.member_id in (${from}::uuid, ${to}::uuid) and f.left_at is null and ${hasFollowUp}
          and not exists (select 1 from ${segmentMembers} em
            where em.segment_id = f.segment_id and em.member_id = f.member_id)
      )
      select a.segment_id
      from effective a join effective b on a.segment_id = b.segment_id
      where a.member_id = ${from}::uuid and b.member_id = ${to}::uuid
        and (a.status is not null or b.status is not null)
        and ${among(sql`a.segment_id`, 'segments')}
    `);
    statusesKept.push(...conflicts.rows.map((r) => ({ from, to, ...r })));
    const movedTags = await tx.execute<{ tag_id: string; tag_name: string }>(sql`
      with moved as (
        insert into ${memberTags} (workspace_id, member_id, tag_id, created_by_type, created_by_id, created_at, origin_identity_id, origin_member_id)
        select t.workspace_id, ${to}::uuid, t.tag_id, t.created_by_type, t.created_by_id, t.created_at,
          ${origin('t.origin_identity_id')}, ${writtenOn('t.origin_member_id', from)}
        from ${memberTags} t
        where t.member_id = ${from}::uuid and ${among(sql`t.tag_id`, 'tags')}
        on conflict do nothing
        returning tag_id
      )
      select moved.tag_id, tags.name as tag_name from moved join tags on tags.id = moved.tag_id
    `);
    adopted.tags += movedTags.rows.length;
    adopted.tagChanges.push(
      ...movedTags.rows.map((r) => ({
        memberId: to,
        tagId: r.tag_id,
        tagName: r.tag_name,
        at: now,
      })),
    );
    move.tags = movedTags.rows.map((r) => r.tag_id).sort();
    // The status of a filter match is about this person. It gets a membership of
    // its own to show, and the one that arrives waits behind it as it was
    // (`keepDuplicates`). An undone merge takes the made one away again. An
    // erasure that gives a row back keeps nothing behind: only the status changes.
    const movedSegments = await tx.execute<{ segment_id: string }>(sql`
      with followed as materialized (
        select f.* from ${segmentMemberships} f
        where f.member_id = ${to}::uuid and f.left_at is null and f.kind = 'filter' and ${hasFollowUp}
          and f.segment_id in (select segment_id from ${segmentMembers} where member_id = ${from}::uuid)
      ), made as (
        insert into ${segmentMembers} (workspace_id, segment_id, member_id, created_by_type, created_by_id, created_at, status, set_by_type, set_by_id, snoozed_until, follow_up)
        select f.workspace_id, f.segment_id, f.member_id, 'system', ${MADE_BY_MERGE}, ${now}::timestamptz,
          f.status, f.set_by_type, f.set_by_id, f.snoozed_until, f.follow_up
        from followed f where ${only === undefined}::boolean
        on conflict do nothing
      ), moved as (
        insert into ${segmentMembers} (workspace_id, segment_id, member_id, created_by_type, created_by_id, created_at, status, set_by_type, set_by_id, snoozed_until, follow_up, origin_identity_id, origin_member_id)
        select s.workspace_id, s.segment_id, ${to}::uuid, s.created_by_type, s.created_by_id, s.created_at,
          case when f.id is null then s.status else f.status end,
          case when f.id is null then s.set_by_type else f.set_by_type end,
          case when f.id is null then s.set_by_id else f.set_by_id end,
          case when f.id is null then s.snoozed_until else f.snoozed_until end,
          case when f.id is null then s.follow_up else f.follow_up end,
          ${origin('s.origin_identity_id')}, ${writtenOn('s.origin_member_id', from)}
        from ${segmentMembers} s
        left join followed f on f.segment_id = s.segment_id
        where s.member_id = ${from}::uuid and ${among(sql`s.segment_id`, 'segments')}
          and (f.id is null or ${only !== undefined}::boolean)
        on conflict do nothing
        returning segment_id
      )
      select segment_id from moved
    `);
    adopted.segments += movedSegments.rows.length;
    move.segments = movedSegments.rows.map((r) => r.segment_id).sort();
    /*
     * The materialised side of the same move.
     *
     * A membership row cannot be re-pointed at the survivor — `member_id` is
     * not in the app role's UPDATE grant, deliberately, because a row that says
     * "this person was in Champions from March" must not be able to become a
     * statement about somebody else. So the loser's open rows are closed and
     * the survivor gains an open row for each segment it did not already hold,
     * which is what the union means here and leaves the merge legible in the
     * segment's history. A status that somebody chose for the loser stays on
     * the closed row, for an undone merge.
     */
    const waits = only === undefined ? waitingFollowUp(from, origin('null::uuid'), now) : null;
    // Edits (including inlined filters) reset the cursor. Even on the
    // first walk, a completed page proves its rows used this definition.
    const currentFilter = sql`g.deleted_at is null and (
      g.evaluated_at <> '9999-01-01T00:00:00Z'::timestamptz or
      (g.evaluated_at is null and g.refresh_cursor is not null and sm.member_id <= g.refresh_cursor))`;
    const left = await tx.execute<MembershipRow & { follow_up: boolean }>(sql`
      update ${segmentMemberships} sm
      set left_at = ${now}::timestamptz,
          left_reason = jsonb_build_object('by', 'merged', 'into', ${to}::text)
            || case when sm.kind <> 'explicit' and ${currentFilter}
                 then jsonb_build_object('definition_version', g.definition_version) else '{}'::jsonb end,
          pending_for = case when sm.kind in ('filter','both') and ${only === undefined}
            and ${currentFilter} then ${to}::uuid end
          ${
            waits === null
              ? sql``
              : sql`, follow_up = case when sm.kind = 'filter' then ${waits} else sm.follow_up end,
          waits_behind = case when sm.kind = 'filter' and coalesce(sm.status, sm.snoozed_until::text) is not null
            then (select anchor_identity_id from members where id = ${to}::uuid) end`
          }
      from segments g
      where sm.member_id = ${from}::uuid and sm.left_at is null and g.id = sm.segment_id
        and ${among(sql`sm.segment_id`, 'segments')}
      returning sm.id, sm.segment_id, sm.member_id, sm.kind,
        sm.pending_for is not null and sm.kind = 'filter' and (sm.snoozed_until is not null or
          (sm.status is not null and sm.set_by_type in ('user','api','operator')))
          and not exists (select 1 from ${segmentMemberships} existing
            where existing.member_id = ${to}::uuid and existing.segment_id = sm.segment_id
              and existing.left_at is null) as follow_up
    `);
    for (const row of left.rows)
      adopted.segmentChanges.push({
        membershipId: row.id,
        segmentId: row.segment_id,
        memberId: row.member_id,
        kind: row.kind,
        direction: 'left',
        ...(row.follow_up && !only ? { followUpFor: to } : {}),
        at: now,
      });
    // A merge may add an explicit reason to an existing filter membership.
    // Keep the survivor's original entry and status on that same row.
    await tx.execute(sql`
      update ${segmentMemberships} sm set kind = 'both'
      where sm.member_id = ${to}::uuid and sm.left_at is null and sm.kind = 'filter'
        and sm.segment_id in (select s.segment_id from ${segmentMembers} s where s.member_id = ${to}::uuid)
        and ${among(sql`sm.segment_id`, 'segments')}
    `);
    const entered = await tx.execute<MembershipRow>(sql`
      insert into ${segmentMemberships}
        (segment_id, member_id, kind, entered_at, entered_reason)
      select s.segment_id, ${to}::uuid, 'explicit', ${now}::timestamptz,
             jsonb_strip_nulls(jsonb_build_object('by', 'merged',
               'from', coalesce(c.entered_reason->>'from', ${from}::text),
               'since', ${instantKey(sql`coalesce((c.entered_reason->>'since')::timestamptz, c.entered_at)`)}))
      from ${segmentMembers} s
      left join lateral (
        select entered_reason, entered_at from ${segmentMemberships}
        where segment_id = s.segment_id and member_id = ${from}::uuid
          and left_at = ${now}::timestamptz and left_reason->>'by' = 'merged'
        order by entered_at desc limit 1
      ) c on true
      where s.member_id = ${to}::uuid and ${among(sql`s.segment_id`, 'segments')}
      on conflict do nothing
      returning id, segment_id, member_id, kind
    `);
    for (const row of entered.rows) {
      adopted.segmentChanges.push({
        membershipId: row.id,
        segmentId: row.segment_id,
        memberId: row.member_id,
        kind: row.kind,
        direction: 'entered',
        at: now,
      });
    }

    // Read the collisions before writing, so the audit row can name the fields.
    const clashes = await tx.execute<{ field_id: string }>(sql`
      select l.field_id
      from ${memberCustomValues} l
      join ${memberCustomValues} s on s.field_id = l.field_id and s.member_id = ${to}::uuid
      where l.member_id = ${from}::uuid
        and ${among(sql`l.field_id`, 'customFields')}
    `);
    adopted.customValuesKept.push(...clashes.rows.map((r) => ({ from, to, fieldId: r.field_id })));

    const movedValues = await tx.execute<{ field_id: string }>(sql`
      with moved as (
        insert into ${memberCustomValues} (workspace_id, member_id, field_id, value, items, observed_at, created_at, updated_at, origin_identity_id, origin_member_id)
        select v.workspace_id, ${to}::uuid, v.field_id, v.value, v.items, v.observed_at, v.created_at, v.updated_at,
          ${origin('v.origin_identity_id')}, ${writtenOn('v.origin_member_id', from)}
        from ${memberCustomValues} v
        where v.member_id = ${from}::uuid and ${among(sql`v.field_id`, 'customFields')}
        on conflict do nothing
        returning field_id
      )
      select field_id from moved
    `);
    adopted.customValues += movedValues.rows.length;
    move.customFields = movedValues.rows.map((r) => r.field_id).sort();
    if (only === undefined)
      duplicates += await keepDuplicates(tx, { from, to, origin: account }, now, move);
    await tx
      .delete(memberTags)
      .where(and(eq(memberTags.memberId, from), among(sql`${memberTags.tagId}`, 'tags')));
    await tx
      .delete(segmentMembers)
      .where(
        and(eq(segmentMembers.memberId, from), among(sql`${segmentMembers.segmentId}`, 'segments')),
      );
    await tx
      .delete(memberCustomValues)
      .where(
        and(
          eq(memberCustomValues.memberId, from),
          among(sql`${memberCustomValues.fieldId}`, 'customFields'),
        ),
      );
  }

  /*
   * A clash is an effect: the loser's row went behind the survivor's. A move
   * whose only effect was that still records it, because an erasure follows a
   * person's rows through these (`carriedMoves`).
   */
  if (
    adopted.tags +
      adopted.segments +
      adopted.customValues +
      notesMoved +
      duplicates +
      statusesKept.length +
      adopted.customValuesKept.length ===
    0
  )
    return adopted;
  await tx.insert(auditEvents).values({
    actorType: 'system',
    action: 'member.labels_adopted',
    groupId: options.groupId ?? null,
    subjects: { moves: recorded },
    before: null,
    after: {
      ...(notesMoved ? { notes: notesMoved } : {}),
      ...(statusesKept.length > 0 ? { statusesKept } : {}),
      tags: adopted.tags,
      segments: adopted.segments,
      customValues: adopted.customValues,
      ...(adopted.customValuesKept.length > 0 ? { kept: adopted.customValuesKept } : {}),
    },
    reason: options.reason ?? 'labels follow the member that kept the identities',
    createdAt: now,
  });
  return adopted;
}

/**
 * Record what a newly split-out member did *not* inherit.
 *
 * No rows move. The point is that the loss is legible: an audit row naming the
 * tags, segments and custom fields that the source member holds and the new one
 * does not, so undoing the split is a decision somebody can make with the facts
 * in front of them.
 */
export async function recordLabelsNotCarried(
  tx: TenantTx,
  splits: readonly { newMemberId: string; from: string }[],
  now: Date,
  groupId?: string,
): Promise<number> {
  const real = splits.filter((s) => s.newMemberId !== s.from);
  if (real.length === 0) return 0;
  const on = [...new Set(real.flatMap((s) => [s.from, s.newMemberId]))];

  const tagRows = await tx
    .select({ memberId: memberTags.memberId, name: tags.name })
    .from(memberTags)
    .innerJoin(tags, eq(tags.id, memberTags.tagId))
    .where(inSet(memberTags.memberId, on, 'uuid'))
    .orderBy(tags.name);
  const segmentRows = await tx
    .select({ memberId: segmentMembers.memberId, name: segments.name })
    .from(segmentMembers)
    .innerJoin(segments, eq(segments.id, segmentMembers.segmentId))
    .where(inSet(segmentMembers.memberId, on, 'uuid'))
    .orderBy(segments.name);
  const valueRows = await tx
    .select({ memberId: memberCustomValues.memberId, name: customFields.key })
    .from(memberCustomValues)
    .innerJoin(customFields, eq(customFields.id, memberCustomValues.fieldId))
    .where(inSet(memberCustomValues.memberId, on, 'uuid'))
    .orderBy(customFields.key);

  /** What `from` holds and the new member does not. */
  const missing = (rows: readonly { memberId: string; name: string }[]) => {
    const by = new Map<string, Set<string>>();
    for (const r of rows) by.set(r.memberId, (by.get(r.memberId) ?? new Set()).add(r.name));
    return (split: { newMemberId: string; from: string }) =>
      [...(by.get(split.from) ?? [])].filter((name) => !by.get(split.newMemberId)?.has(name));
  };
  const tagsOf = missing(tagRows);
  const segmentsOf = missing(segmentRows);
  const valuesOf = missing(valueRows);

  const rows: (typeof auditEvents.$inferInsert)[] = [];
  for (const split of real) {
    const left = {
      tags: tagsOf(split),
      segments: segmentsOf(split),
      customFields: valuesOf(split),
    };
    if (left.tags.length + left.segments.length + left.customFields.length === 0) continue;
    rows.push({
      actorType: 'system',
      action: 'member.labels_not_carried',
      groupId: groupId ?? null,
      subjects: { memberId: split.newMemberId, from: split.from },
      before: null,
      after: left,
      reason: 'A split leaves tags, segments and custom fields with the member that kept them.',
      createdAt: now,
    });
  }
  for (const batch of inChunks(rows, 1000)) await tx.insert(auditEvents).values(batch);
  return rows.length;
}

/**
 * The memberships with a status that can be about the person although it was
 * set before them, or on another member (`statusHistory`). Read before any
 * label goes: what shows on a member says whose the status is.
 */
async function quotedStatuses(
  tx: TenantTx,
  scope: ErasureScope,
  { moves }: AttributedLabels,
): Promise<string[]> {
  if (scope.memberIds.length === 0) return [];
  const reached = [...new Set([...scope.memberIds, ...moves.flatMap((m) => [m.from, m.to])])];
  const { rows } = await tx.execute<{
    id: string;
    member: string;
    segment: string;
    at: Date | null;
    guests: { account: string; since: string }[] | null;
  }>(sql`
    select s.id, s.member_id as member, s.segment_id as segment, s.left_at as at,
      case when s.left_at is null then (
        select jsonb_agg(jsonb_build_object('account', g.origin_identity_id, 'since', g.since)) from (
          select origin_identity_id, created_at as since from segment_members
          where segment_id = s.segment_id and member_id = s.member_id
          union all
          select origin_identity_id, (label ->> 'created_at')::timestamptz from label_duplicates
          where segment_id = s.segment_id and member_id = s.member_id
        ) g where g.origin_identity_id is not null) end as guests
    from segment_memberships s
    where (s.status is not null or s.snoozed_until is not null or s.set_by_type is not null)
      and s.member_id = any(${sql.param(reached)}::uuid[])`);
  if (rows.length === 0) return [];
  const { quotes } = await statusHistory(tx, scope, moves);
  const now = await clockNow(tx);
  const windows = await identityWindows(tx, [
    ...new Set(rows.flatMap((r) => (r.guests ?? []).map((g) => g.account))),
  ]);
  /** Whether the account came to the member with this move, or before it. */
  const moved = (account: string, m: { from: string; to: string; at: number }) => {
    const on = (memberId: string, still: boolean) =>
      windows.some(
        (w) =>
          w.identityId === account &&
          w.memberId === memberId &&
          (w.from === null || w.from.getTime() <= m.at) &&
          (!still || w.to === null || w.to.getTime() >= m.at),
      );
    return on(m.from, false) && on(m.to, true);
  };
  return rows
    .filter((r) =>
      quotes(r.member, r.segment, r.at === null ? now : new Date(r.at), (m) =>
        (r.guests ?? []).some((g) => new Date(g.since).getTime() <= m.at && moved(g.account, m)),
      ),
    )
    .map((r) => r.id);
}

/**
 * Every label row that is a copy of an erased person, removed. Erasure only
 * (ADR 0016).
 *
 * The erased members' own tags, explicit memberships and custom values all go
 * (ADR 0023), as do the rows on *other* member ids that the
 * erasure's scope attributes to the person — a tag that came onto another
 * member with a wrong merge and stayed there when the merge was undone, a
 * value set on that member while it held the person's accounts
 * (`attributedLabels`). `erasure` is the scope and the rows the destructive
 * phase decided on; without it both are worked out here.
 */
export async function clearMemberLabels(
  tx: TenantTx,
  memberIds: readonly string[],
  erasure?: { scope: ErasureScope; labels: AttributedLabels },
): Promise<{
  tags: number;
  segments: number;
  customValues: number;
  /** The other members whose tags or values are different now: `key` is the tag or the field. */
  others: { tags: LabelChange[]; customFields: LabelChange[] };
}> {
  const others: { tags: LabelChange[]; customFields: LabelChange[] } = {
    tags: [],
    customFields: [],
  };
  if (memberIds.length === 0) return { tags: 0, segments: 0, customValues: 0, others };
  await lockSegmentRows(tx);
  const ids = [...memberIds];
  const scope = erasure?.scope ?? (await erasureSubjects(tx, ids));
  const labels = erasure?.labels ?? (await attributedLabels(tx, scope, ids));
  const quoted = await quotedStatuses(tx, scope, labels);
  const own = new Set(ids);
  const removedTags = await tx
    .delete(memberTags)
    .where(sql`${memberTags.memberId} = any(${sql.param(ids)}::uuid[])`)
    .returning({ tagId: memberTags.tagId });
  const removedSegments = await tx
    .delete(segmentMembers)
    .where(sql`${segmentMembers.memberId} = any(${sql.param(ids)}::uuid[])`)
    .returning({ segmentId: segmentMembers.segmentId });
  const removedValues = await tx
    .delete(memberCustomValues)
    .where(sql`${memberCustomValues.memberId} = any(${sql.param(ids)}::uuid[])`)
    .returning({ fieldId: memberCustomValues.fieldId });
  /*
   * Rows on other ids, by key *and* write stamp: only the row that was
   * decided on goes, never a later write under the same key.
   */
  const stamped = <T extends { memberId: string; stamp: string }>(
    rows: readonly T[],
    key: (r: T) => string,
  ) =>
    rows
      .filter((r) => !own.has(r.memberId))
      .map((r) => ({ member_id: r.memberId, label_id: key(r), stamp: r.stamp }));
  // Keep microsecond stamps as strings until Postgres casts them to bigint.
  // A history-sized tuple list must not allocate three bind parameters per row.
  const decidedKeys = (rows: ReturnType<typeof stamped>) => sql`
    select member_id, label_id, stamp from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      as decided(member_id uuid, label_id uuid, stamp bigint)`;
  // A row that waits behind one of these is another person's: it shows instead.
  if (labels.duplicates.length > 0)
    await tx.execute(
      sql`delete from label_duplicates where id = any(${sql.param(labels.duplicates)}::uuid[])`,
    );
  const uncovered = async (
    kind: Kind,
    table: string,
    key: string,
    written: string,
    rows: ReturnType<typeof stamped>,
  ) => {
    if (rows.length === 0) return { rows, shown: 0 };
    const covering = await tx.execute<{ member_id: string; label_id: string }>(sql`
      select member_id, ${sql.raw(key)} as label_id from ${sql.raw(table)} l
      where (member_id, ${sql.raw(key)}, ${WRITE_STAMP(written)}) in (${decidedKeys(rows)})
        and exists (select 1 from label_duplicates d
          where d.member_id = l.member_id and d.${sql.raw(key)} = l.${sql.raw(key)})`);
    const shown = new Set(covering.rows.map((r) => `${r.member_id}|${r.label_id}`));
    await uncoverLabels(
      tx,
      kind,
      covering.rows.map((r) => ({ memberId: r.member_id, key: r.label_id })),
      await clockNow(tx),
    );
    // Another value shows; a tag that waited is the same tag.
    if (kind === 'customFields')
      others.customFields.push(
        ...covering.rows.map((r) => ({ memberId: r.member_id, key: r.label_id })),
      );
    return {
      rows: rows.filter((r) => !shown.has(`${r.member_id}|${r.label_id}`)),
      shown: shown.size,
    };
  };
  // The membership is somebody else's, and only its status is about the person.
  if (labels.statuses.length > 0)
    await tx.execute(sql`
      update segment_members set status = null, set_by_type = null, set_by_id = null
      -- One that says itself where it was written is judged by that, below.
      where not coalesce(follow_up ? 'status', false) and (member_id, segment_id, ${WRITE_STAMP('created_at')})
        in (${decidedKeys(stamped(labels.statuses, (r) => r.segmentId))})`);
  if (labels.duplicateStatuses.length > 0)
    await tx.execute(sql`
      update label_duplicates
      set label = label || '{"status": null, "set_by_type": null, "set_by_id": null}'::jsonb
      where id = any(${sql.param(labels.duplicateStatuses)}::uuid[])
        and not coalesce(label -> 'follow_up' ? 'status', false)`);
  const { rows: otherTags, shown: tagsShown } = await uncovered(
    'tags',
    'member_tags',
    'tag_id',
    'created_at',
    stamped(labels.tags, (r) => r.tagId),
  );
  const { rows: otherSegments, shown: segmentsShown } = await uncovered(
    'segments',
    'segment_members',
    'segment_id',
    'created_at',
    stamped(labels.segments, (r) => r.segmentId),
  );
  const { rows: otherValues, shown: valuesShown } = await uncovered(
    'customFields',
    'member_custom_values',
    'field_id',
    'updated_at',
    stamped(labels.customValues, (r) => r.fieldId),
  );
  let tagsRemoved = removedTags.length + tagsShown;
  let segmentsRemoved = removedSegments.length + segmentsShown;
  let valuesRemoved = removedValues.length + valuesShown;
  if (otherTags.length > 0) {
    const gone = await tx.execute<{ memberId: string; key: string }>(sql`delete from ${memberTags}
        where (member_id, tag_id, ${WRITE_STAMP('created_at')}) in (${decidedKeys(otherTags)})
        returning member_id as "memberId", tag_id as key`);
    others.tags.push(...gone.rows);
    tagsRemoved += gone.rows.length;
  }
  if (otherSegments.length > 0) {
    const gone = (
      await tx.execute<{ member_id: string; segment_id: string }>(sql`delete from ${segmentMembers}
        where (member_id, segment_id, ${WRITE_STAMP('created_at')}) in (${decidedKeys(otherSegments)})
        returning member_id, segment_id`)
    ).rows;
    segmentsRemoved += gone.length;
    // Remove the explicit reason. A filter membership remains continuous;
    // profile recomputation checks whether it still matches after erasure.
    if (gone.length > 0) {
      await tx.execute(sql`update ${segmentMemberships} sm set kind = 'filter'
        where sm.left_at is null and sm.kind = 'both'
          and (sm.member_id, sm.segment_id) in (
            select member_id, segment_id from jsonb_to_recordset(${JSON.stringify(gone)}::jsonb)
              as removed(member_id uuid, segment_id uuid))`);
      await tx.execute(sql`
        with closed as (
        update ${segmentMemberships} sm
        set pending_for = null, left_at = clock_timestamp(), left_reason = jsonb_build_object('by', 'redacted'), status = null, set_by_type = null, set_by_id = null, snoozed_until = null
        where sm.left_at is null and sm.kind = 'explicit'
          and (sm.member_id, sm.segment_id) in (
            select member_id, segment_id from jsonb_to_recordset(${JSON.stringify(gone)}::jsonb)
              as removed(member_id uuid, segment_id uuid))
        returning member_id, segment_id)
        update ${segmentMemberships} set pending_for = null
        where left_at is not null and pending_for is not null
          and (pending_for, segment_id) in (select member_id, segment_id from closed)
      `);
    }
  }
  if (otherValues.length > 0) {
    const gone = await tx.execute<{
      memberId: string;
      key: string;
    }>(sql`delete from ${memberCustomValues}
        where (member_id, field_id, ${WRITE_STAMP('updated_at')}) in (${decidedKeys(otherValues)})
        returning member_id as "memberId", field_id as key`);
    others.customFields.push(...gone.rows);
    valuesRemoved += gone.rows.length;
  }
  /*
   * The materialised memberships close rather than vanish (ADR 0025).
   * A segment's history is the community's record of its own shape, and an
   * erasure is owed the person's data — not a hole where a member count used
   * to be. What is left is two ids and a timestamp, which is what the member row
   * itself is after `redact_member()` has run. They close by the clock: now() is
   * when the erasure began to wait for its lock, and one can open after that. A status somebody set on the
   * membership (ADR 0036) is somebody's words about this person, so it goes.
   */
  // An erased holder can have incoming marks even without an open row.
  await tx.execute(sql`update ${segmentMemberships} set pending_for = null
    where pending_for = any(${sql.param(ids)}::uuid[])`);
  await tx.execute(sql`
    update ${segmentMemberships} sm
    set left_at = clock_timestamp(), left_reason = jsonb_build_object('by', 'redacted'), status = null, set_by_type = null, set_by_id = null, snoozed_until = null
    where sm.left_at is null and sm.member_id = any(${sql.param(ids)}::uuid[])
  `);
  /*
   * …and every status the erasure's scope attributes to the person, on any
   * member id, open or closed (`erasureSubjects`).
   * A status outlives its row's open life as history (the filter stopped
   * matching, or the person was added by hand and the filter row was closed by
   * the promotion), and history about an erased person is exactly what this
   * function exists to remove. `status` is the one column of a closed row
   * `ocmgr_app` may update (migration 0097).
   *
   * A status was written when its latest `segment.member_status_changed` row
   * inside the membership's open life says; a status with no such row (one
   * written before those rows were) may have been written at any moment the
   * membership was open, so the whole of that life is compared. It can also be
   * older than the membership, when it came with a merge or an undo
   * (`clearFollowUps`), or from the membership before it (`statusHistory`).
   */
  if (scope.memberIds.length > 0) {
    // One that a merge or an undo touched says itself whose it is, and is left
    // out of what the history decides below.
    await clearFollowUps(tx, scope);
    if (quoted.length > 0)
      await tx.execute(sql`
        update ${segmentMemberships} sm set
          status = case when sm.follow_up ? 'status' then sm.status end,
          set_by_type = case when sm.follow_up ? 'status' then sm.set_by_type end,
          set_by_id = case when sm.follow_up ? 'status' then sm.set_by_id end,
          -- A snooze that was set here is judged by that edit, below.
          snoozed_until = case when sm.follow_up ? 'snooze' or ${followUpWritten('snooze', true)} is not null
            then sm.snoozed_until end
        where sm.id = any(${sql.param(quoted)}::uuid[])`);
    const about = (kind: 'status' | 'snooze') => {
      const written = followUpWritten(kind);
      return sql`(not coalesce(sm.follow_up ? ${kind}::text, false) and case when ${written} is not null
        then ${scopeWhere(scope, sql`sm.member_id`, written)}
        else ${scopeOverlapsWhere(scope, sql`sm.member_id`, sql`sm.entered_at`, sql`coalesce(sm.left_at, clock_timestamp())`)}
      end)`;
    };
    const on = sql`sm.member_id = any(${sql`array(select jsonb_array_elements_text(${JSON.stringify(scope.memberIds)}::jsonb))::uuid[]`})`;
    await tx.execute(sql`
      update ${segmentMemberships} sm set status = null, set_by_type = null, set_by_id = null
      where (sm.status is not null or sm.set_by_type is not null) and ${on} and ${about('status')}`);
    await tx.execute(sql`
      update ${segmentMemberships} sm set snoozed_until = null
      where sm.snoozed_until is not null and ${on} and ${about('snooze')}`);
  }
  // Transition field values belong to the person at the instant of the move.
  // Keep anonymous sizes, but erase explanations at either attributed endpoint.
  await tx.execute(sql`
    update ${segmentMemberships} sm set change = null, left_change = null
    where sm.member_id = any(${sql`array(select jsonb_array_elements_text(${JSON.stringify(scope.memberIds)}::jsonb))::uuid[]`})
      and (change is not null or left_change is not null)
      and (${scopeWhere(scope, sql`sm.member_id`, sql`sm.entered_at`)}
        or (sm.left_at is not null and ${scopeWhere(scope, sql`sm.member_id`, sql`sm.left_at`)}))
  `);
  return {
    tags: tagsRemoved,
    segments: segmentsRemoved,
    customValues: valuesRemoved,
    others,
  };
}

/** Tag assignments on a member, for the read paths that need one member. */
export async function memberTagIds(tx: TenantTx, memberId: string): Promise<string[]> {
  const rows = await tx
    .select({ tagId: memberTags.tagId })
    .from(memberTags)
    .where(and(eq(memberTags.memberId, memberId)));
  return rows.map((r) => r.tagId);
}
