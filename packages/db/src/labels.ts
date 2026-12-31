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
 *   loser's goes on the audit row rather than over the top of it: an automatic
 *   merge must not overwrite a value a person set.
 * - **A split gives back only what a merge carried.** The audit trail names the
 *   rows each merge moved, so they return with the accounts they came with
 *   (`label-returns.ts` in the engine). Nothing in a tag written while the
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
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { type AttributedLabels, attributedLabels, WRITE_STAMP } from './erasure-labels.js';
import {
  type ErasureScope,
  erasureSubjects,
  scopeOverlapsWhere,
  scopeWhere,
} from './erasure-subjects.js';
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
  /**
   * Move only these rows, by tag, segment, field and note id, rather than
   * everything on `from`: an erasure giving back the rows on the erased id
   * that were written about somebody else, or an undone merge what it carried.
   */
  only?: { tags: string[]; segments: string[]; customFields: string[]; notes: string[] };
  /** An undone merge: `from` stays a member, so what its filters say stays too. */
  returned?: true;
}

/**
 * One move as `member.labels_adopted` records it: the pair, and the ids of the
 * rows it carried onto `to` — every list present, empty when it carried none of
 * that kind, which is how a reader tells this shape from the one written before
 * the lists existed. Rows the survivor already held are under `held`: `on
 * conflict do nothing` kept the survivor's own row and the loser's went. `kept`
 * and `statusesKept` quote the custom values and statuses that went with them.
 * The times say which rows an earlier merge had brought to `from`.
 */
export interface AdoptedMove {
  from: string;
  to: string;
  tags: string[];
  segments: string[];
  notes: string[];
  customFields: string[];
  /** Row id to when it was written, in milliseconds. */
  held?: { tags: Record<string, number>; segments: Record<string, number> };
  /** The same for every custom value on `from`, moved or not. */
  written?: Record<string, number>;
  /** An undone merge: these rows went back to the person they came with. */
  returned?: true;
}

/** Actual membership transitions, not requested moves. Promotions are excluded. */
export interface MergedSegmentChange {
  membershipId: string;
  segmentId: string;
  memberId: string;
  kind: 'explicit' | 'filter' | 'both';
  direction: 'entered' | 'left';
  at: Date;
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
   * entry names the move it came from, so erasing one member can remove its
   * own entries from a batch's audit row without blanking the others'.
   */
  customValuesKept: {
    from: string;
    to: string;
    fieldId: string;
    survivor: string | null;
    loser: string | null;
  }[];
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
  options: {
    reason?: string;
    /**
     * Whether the audit row quotes the statuses and values a clash kept and
     * discarded. A merge does, so its undo can be decided with them in front
     * of somebody; an erasure giving rows back does not, and its row is ids
     * and counts only.
     */
    quoteClashes?: boolean;
    groupId?: string;
  } = {},
): Promise<AdoptedLabels> {
  const real = moves.filter((m) => m.from !== m.to);
  const adopted = empty();
  if (real.length === 0) return adopted;

  // Definitions cannot change under either graph mode. The matcher locks both
  // members FOR UPDATE before moving their labels; no definition is written.
  await lockSegmentRows(tx, 'held');

  let notesMoved = 0;
  const statusesKept: {
    from: string;
    to: string;
    segment_id: string;
    survivor: string | null;
    loser: string | null;
  }[] = [];
  /*
   * Which rows each move actually carried, by id. A label keeps
   * its `created_at` when it moves, so without this a tag that arrived on the
   * survivor with the loser cannot be told from one written on the survivor
   * before the merge — and after the merge is undone, the moved one stays on
   * the survivor as a copy of the other person. Ids only: a tag id, a segment
   * id, a note id and a custom field id are structure, never what they say.
   */
  const recorded: AdoptedMove[] = adopted.moves;
  for (const { from, to, only, returned } of real) {
    const by = returned ? 'unmerged' : 'merged';
    const move: AdoptedMove = {
      from,
      to,
      tags: [],
      segments: [],
      notes: [],
      customFields: [],
      ...(returned ? { returned } : {}),
    };
    recorded.push(move);
    // Both endpoints matter: the survivor may need its explicit membership
    // mirror repaired even when the loser has no labels. Keep this under the
    // existing locks and reread per move: an earlier move can populate either
    // endpoint, and ownership must never be cached across savepoint rollbacks.
    const [presence] = (
      await tx.execute<{ present: boolean }>(sql`
        select exists(select 1 from ${notes} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${memberTags} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${segmentMembers} where member_id in (${from}::uuid, ${to}::uuid))
          or exists(select 1 from ${segmentMemberships} where member_id in (${from}::uuid, ${to}::uuid) and left_at is null)
          or exists(select 1 from ${memberCustomValues} where member_id in (${from}::uuid, ${to}::uuid)) as present
      `)
    ).rows;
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
      .set({ memberId: to })
      .where(and(eq(notes.memberId, from), among(sql`${notes.id}`, 'notes')))
      .returning({ id: notes.id });
    notesMoved += movedNotes.length;
    move.notes = movedNotes.map((n) => n.id).sort();
    const conflicts = await tx.execute<{
      segment_id: string;
      survivor: string | null;
      loser: string | null;
    }>(sql`
      select a.segment_id, b.status as survivor, a.status as loser
      from ${segmentMembers} a join ${segmentMembers} b on a.segment_id = b.segment_id
      where a.member_id = ${from}::uuid and b.member_id = ${to}::uuid
        and (a.status is not null or b.status is not null)
        and ${among(sql`a.segment_id`, 'segments')}
    `);
    statusesKept.push(...conflicts.rows.map((r) => ({ from, to, ...r })));
    const movedTags = await tx.execute<{ tag_id: string; tag_name: string }>(sql`
      with moved as (
        insert into ${memberTags} (workspace_id, member_id, tag_id, created_by_type, created_by_id, created_at)
        select t.workspace_id, ${to}::uuid, t.tag_id, t.created_by_type, t.created_by_id, t.created_at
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
    const goneTags = await tx
      .delete(memberTags)
      .where(and(eq(memberTags.memberId, from), among(sql`${memberTags.tagId}`, 'tags')))
      .returning({ id: memberTags.tagId, at: memberTags.createdAt });

    const movedSegments = await tx.execute<{ segment_id: string }>(sql`
      with moved as (
        insert into ${segmentMembers} (workspace_id, segment_id, member_id, created_by_type, created_by_id, created_at, status, set_by_type, set_by_id, snoozed_until)
        select s.workspace_id, s.segment_id, ${to}::uuid, s.created_by_type, s.created_by_id, s.created_at, s.status, s.set_by_type, s.set_by_id, s.snoozed_until
        from ${segmentMembers} s
        where s.member_id = ${from}::uuid and ${among(sql`s.segment_id`, 'segments')}
        on conflict do nothing
        returning segment_id
      )
      select segment_id from moved
    `);
    adopted.segments += movedSegments.rows.length;
    move.segments = movedSegments.rows.map((r) => r.segment_id).sort();
    const goneSegments = await tx
      .delete(segmentMembers)
      .where(
        and(eq(segmentMembers.memberId, from), among(sql`${segmentMembers.segmentId}`, 'segments')),
      )
      .returning({ id: segmentMembers.segmentId, at: segmentMembers.createdAt });

    /*
     * The materialised side of the same move.
     *
     * A membership row cannot be re-pointed at the survivor — `member_id` is
     * not in the app role's UPDATE grant, deliberately, because a row that says
     * "this person was in Champions from March" must not be able to become a
     * statement about somebody else. So the loser's open rows are closed and
     * the survivor gains an open row for each segment it did not already hold,
     * which is what the union means here and leaves the merge legible in the
     * segment's history.
     */
    if (returned)
      await tx.execute(sql`
        update ${segmentMemberships} sm set kind = 'filter'
        where sm.member_id = ${from}::uuid and sm.left_at is null and sm.kind = 'both'
          and ${among(sql`sm.segment_id`, 'segments')}
      `);
    const left = await tx.execute<MembershipRow>(sql`
      update ${segmentMemberships} sm
      set left_at = ${now}::timestamptz,
          left_reason = jsonb_build_object('by', ${by}::text, 'into', ${to}::text)
      where sm.member_id = ${from}::uuid and sm.left_at is null
        and ${returned ? sql`sm.kind = 'explicit'` : sql`true`}
        and ${among(sql`sm.segment_id`, 'segments')}
      returning sm.id, sm.segment_id, sm.member_id, sm.kind
    `);
    for (const row of left.rows)
      adopted.segmentChanges.push({
        membershipId: row.id,
        segmentId: row.segment_id,
        memberId: row.member_id,
        kind: row.kind,
        direction: 'left',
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
             jsonb_build_object('by', ${by}::text, 'from', ${from}::text)
      from ${segmentMembers} s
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

    // Read the collisions before writing, so the audit row can say which value
    // the merge kept and which it did not.
    const clashes = await tx.execute<{
      field_id: string;
      survivor: string | null;
      loser: string | null;
    }>(sql`
      select l.field_id, s.value as survivor, l.value as loser
      from ${memberCustomValues} l
      join ${memberCustomValues} s on s.field_id = l.field_id and s.member_id = ${to}::uuid
      where l.member_id = ${from}::uuid
        and ${among(sql`l.field_id`, 'customFields')}
    `);
    adopted.customValuesKept.push(
      ...clashes.rows.map((r) => ({
        from,
        to,
        fieldId: r.field_id,
        survivor: r.survivor,
        loser: r.loser,
      })),
    );

    const movedValues = await tx.execute<{ field_id: string }>(sql`
      with moved as (
        insert into ${memberCustomValues} (workspace_id, member_id, field_id, value, observed_at, created_at, updated_at)
        select v.workspace_id, ${to}::uuid, v.field_id, v.value, v.observed_at, v.created_at, ${now}::timestamptz
        from ${memberCustomValues} v
        where v.member_id = ${from}::uuid and ${among(sql`v.field_id`, 'customFields')}
        on conflict do nothing
        returning field_id
      )
      select field_id from moved
    `);
    adopted.customValues += movedValues.rows.length;
    move.customFields = movedValues.rows.map((r) => r.field_id).sort();
    const goneValues = await tx
      .delete(memberCustomValues)
      .where(
        and(
          eq(memberCustomValues.memberId, from),
          among(sql`${memberCustomValues.fieldId}`, 'customFields'),
        ),
      )
      .returning({ id: memberCustomValues.fieldId, at: memberCustomValues.updatedAt });
    const written = (gone: { id: string; at: Date }[], moved: string[] = []) =>
      Object.fromEntries(
        gone.filter((r) => !moved.includes(r.id)).map((r) => [r.id, r.at.getTime()]),
      );
    const held = {
      tags: written(goneTags, move.tags),
      segments: written(goneSegments, move.segments),
    };
    if (Object.keys(held.tags).length + Object.keys(held.segments).length > 0) move.held = held;
    if (goneValues.length > 0) move.written = written(goneValues);
  }

  /*
   * A clash is an effect: the loser's value was deleted and the survivor's
   * stood. A move whose only effect was that still records it,
   * so the discarded value is not gone with nothing written down. So does one
   * that only found the same tag on both sides: an undo gives it to both.
   */
  if (
    adopted.tags +
      adopted.segments +
      adopted.customValues +
      notesMoved +
      statusesKept.length +
      adopted.customValuesKept.length ===
      0 &&
    !recorded.some((move) => move.held)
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
      ...(statusesKept.length
        ? {
            statusesKept:
              options.quoteClashes === false
                ? statusesKept.map(({ from, to, segment_id }) => ({ from, to, segment_id }))
                : statusesKept,
          }
        : {}),
      tags: adopted.tags,
      segments: adopted.segments,
      customValues: adopted.customValues,
      ...(adopted.customValuesKept.length > 0
        ? {
            kept:
              options.quoteClashes === false
                ? adopted.customValuesKept.map(({ from, to, fieldId }) => ({ from, to, fieldId }))
                : adopted.customValuesKept,
          }
        : {}),
    },
    reason: options.reason ?? 'labels follow the member that kept the identities',
    createdAt: now,
  });
  return adopted;
}

/** Rows that a merge dropped, for the member that holds their person now. */
export interface LabelCopy {
  /** The member that the dropped rows were written on. */
  from: string;
  to: string;
  tags: string[];
  segments: { id: string; status: string | null }[];
  customFields: { id: string; value: string; at: Date }[];
}

/**
 * Write each copy that `to` does not hold yet. Each one is on the audit trail
 * as a row that came home from `from`, so a later undo knows whose it is. So
 * is one that `to` has no place for, as a merge records it.
 */
export async function copyHeldLabels(
  tx: TenantTx,
  copies: readonly LabelCopy[],
  now: Date,
  groupId?: string,
): Promise<Pick<AdoptedLabels, 'tagChanges' | 'segmentChanges'> & { fields: LabelKeys[] }> {
  await lockSegmentRows(tx, 'held');
  const out = {
    tagChanges: [] as MergedTagChange[],
    segmentChanges: [] as MergedSegmentChange[],
    fields: [] as LabelKeys[],
  };
  const moves: AdoptedMove[] = [];
  const kept: { from: string; to: string; fieldId: string; loser: string }[] = [];
  const statusesKept: { from: string; to: string; segment_id: string; loser: string }[] = [];
  for (const { from, to, ...rows } of copies) {
    const tags = await tx.execute<{ tag_id: string; tag_name: string }>(sql`
      with copied as (
        insert into ${memberTags} (member_id, tag_id, created_by_type, created_at)
        select ${to}::uuid, t.id, 'system', ${now}::timestamptz from tags t
        where t.id = any(${sql.param(rows.tags)}::uuid[])
        on conflict do nothing
        returning tag_id
      )
      select copied.tag_id, tags.name as tag_name from copied join tags on tags.id = copied.tag_id
    `);
    for (const r of tags.rows)
      out.tagChanges.push({ memberId: to, tagId: r.tag_id, tagName: r.tag_name, at: now });

    const segments = await tx.execute<{ segment_id: string }>(sql`
      insert into ${segmentMembers} (segment_id, member_id, created_by_type, status, created_at)
      select l.id, ${to}::uuid, 'system', l.status, ${now}::timestamptz
      from jsonb_to_recordset(${JSON.stringify(rows.segments)}::jsonb) as l(id uuid, status text)
        join segments s on s.id = l.id
      on conflict do nothing
      returning segment_id
    `);
    const added = segments.rows.map((r) => r.segment_id);
    await tx.execute(sql`
      update ${segmentMemberships} sm set kind = 'both'
      where sm.member_id = ${to}::uuid and sm.left_at is null and sm.kind = 'filter'
        and sm.segment_id = any(${sql.param(added)}::uuid[])
    `);
    const entered = await tx.execute<MembershipRow>(sql`
      insert into ${segmentMemberships} (segment_id, member_id, kind, entered_at, entered_reason)
      select id, ${to}::uuid, 'explicit', ${now}::timestamptz,
             jsonb_build_object('by', 'unmerged', 'from', ${from}::text)
      from unnest(${sql.param(added)}::uuid[]) as id
      on conflict do nothing
      returning id, segment_id, member_id, kind
    `);
    for (const row of entered.rows)
      out.segmentChanges.push({
        membershipId: row.id,
        segmentId: row.segment_id,
        memberId: row.member_id,
        kind: row.kind,
        direction: 'entered',
        at: now,
      });

    const values = await tx.execute<{ field_id: string }>(sql`
      insert into ${memberCustomValues} (member_id, field_id, value, observed_at, created_at, updated_at)
      select ${to}::uuid, l.id, l.value, l.at, ${now}::timestamptz, ${now}::timestamptz
      from jsonb_to_recordset(${JSON.stringify(rows.customFields)}::jsonb)
        as l(id uuid, value text, at timestamptz)
        join custom_fields f on f.id = l.id
      on conflict do nothing
      returning field_id
    `);
    const fields = values.rows.map((r) => r.field_id);
    if (fields.length > 0) out.fields.push({ memberId: to, ids: fields });
    const tagged = tags.rows.map((r) => r.tag_id);
    const dropped = (ids: string[], placed: string[]) =>
      Object.fromEntries(ids.filter((id) => !placed.includes(id)).map((id) => [id, now.getTime()]));
    for (const s of rows.segments)
      if (s.status !== null && !added.includes(s.id))
        statusesKept.push({ from, to, segment_id: s.id, loser: s.status });
    for (const f of rows.customFields)
      if (!fields.includes(f.id)) kept.push({ from, to, fieldId: f.id, loser: f.value });
    moves.push({
      from,
      to,
      held: {
        tags: dropped(rows.tags, tagged),
        segments: dropped(
          rows.segments.map((s) => s.id),
          added,
        ),
      },
      tags: tagged.sort(),
      segments: added.sort(),
      notes: [],
      customFields: fields.sort(),
      // Written on `from` itself, whatever had been moved there before.
      written: Object.fromEntries(rows.customFields.map((f) => [f.id, 0])),
      returned: true,
    });
  }
  if (moves.length === 0) return out;
  const count = (kind: 'tags' | 'segments' | 'customFields') =>
    moves.reduce((n, m) => n + m[kind].length, 0);
  await tx.insert(auditEvents).values({
    actorType: 'system',
    action: 'member.labels_adopted',
    groupId: groupId ?? null,
    subjects: { moves },
    before: null,
    after: {
      tags: count('tags'),
      segments: count('segments'),
      customValues: count('customFields'),
      ...(statusesKept.length > 0 ? { statusesKept } : {}),
      ...(kept.length > 0 ? { kept } : {}),
    },
    reason: 'an undone merge: labels that the merge had dropped',
    createdAt: now,
  });
  return out;
}

/** Custom fields written on one member. */
export interface LabelKeys {
  memberId: string;
  ids: string[];
}

/**
 * Record what a newly split-out member did *not* inherit.
 *
 * No rows move. The point is that the loss is legible: an audit row naming the
 * tags, segments and custom fields the source member still holds, so undoing
 * the split is a decision somebody can make with the facts in front of them.
 */
export async function recordLabelsNotCarried(
  tx: TenantTx,
  splits: readonly { newMemberId: string; from: string }[],
  now: Date,
): Promise<number> {
  const real = splits.filter((s) => s.newMemberId !== s.from);
  if (real.length === 0) return 0;
  const sources = [...new Set(real.map((s) => s.from))];

  const tagRows = await tx
    .select({ memberId: memberTags.memberId, name: tags.name })
    .from(memberTags)
    .innerJoin(tags, eq(tags.id, memberTags.tagId))
    .where(inArray(memberTags.memberId, sources));
  const segmentRows = await tx
    .select({ memberId: segmentMembers.memberId, name: segments.name })
    .from(segmentMembers)
    .innerJoin(segments, eq(segments.id, segmentMembers.segmentId))
    .where(inArray(segmentMembers.memberId, sources));
  const valueRows = await tx
    .select({ memberId: memberCustomValues.memberId, key: customFields.key })
    .from(memberCustomValues)
    .innerJoin(customFields, eq(customFields.id, memberCustomValues.fieldId))
    .where(inArray(memberCustomValues.memberId, sources));

  const by = <T extends { memberId: string }>(rows: T[], pick: (r: T) => string) => {
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.memberId, [...(out.get(r.memberId) ?? []), pick(r)]);
    return out;
  };
  const tagsBy = by(tagRows, (r) => r.name);
  const segmentsBy = by(segmentRows, (r) => r.name);
  const valuesBy = by(valueRows, (r) => r.key);

  let written = 0;
  for (const split of real) {
    const carried = {
      tags: tagsBy.get(split.from) ?? [],
      segments: segmentsBy.get(split.from) ?? [],
      customFields: valuesBy.get(split.from) ?? [],
    };
    if (carried.tags.length + carried.segments.length + carried.customFields.length === 0) continue;
    await tx.insert(auditEvents).values({
      actorType: 'system',
      action: 'member.labels_not_carried',
      subjects: { memberId: split.newMemberId, from: split.from },
      before: null,
      after: carried,
      reason: 'A split leaves tags, segments and custom fields with the member that kept them.',
      createdAt: now,
    });
    written += 1;
  }
  return written;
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
): Promise<{ tags: number; segments: number; customValues: number }> {
  if (memberIds.length === 0) return { tags: 0, segments: 0, customValues: 0 };
  await lockSegmentRows(tx);
  const ids = [...memberIds];
  const scope = erasure?.scope ?? (await erasureSubjects(tx, ids));
  const labels = erasure?.labels ?? (await attributedLabels(tx, scope, ids));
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
  const otherTags = stamped(labels.tags, (r) => r.tagId);
  const otherSegments = stamped(labels.segments, (r) => r.segmentId);
  const otherValues = stamped(labels.customValues, (r) => r.fieldId);
  let tagsRemoved = removedTags.length;
  let segmentsRemoved = removedSegments.length;
  let valuesRemoved = removedValues.length;
  if (otherTags.length > 0)
    tagsRemoved += (
      await tx.execute(sql`delete from ${memberTags}
        where (member_id, tag_id, ${WRITE_STAMP('created_at')}) in (${decidedKeys(otherTags)})
        returning tag_id`)
    ).rows.length;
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
        update ${segmentMemberships} sm
        set left_at = clock_timestamp(), left_reason = jsonb_build_object('by', 'redacted'), status = null, set_by_type = null, set_by_id = null, snoozed_until = null
        where sm.left_at is null and sm.kind = 'explicit'
          and (sm.member_id, sm.segment_id) in (
            select member_id, segment_id from jsonb_to_recordset(${JSON.stringify(gone)}::jsonb)
              as removed(member_id uuid, segment_id uuid))
      `);
    }
  }
  if (otherValues.length > 0)
    valuesRemoved += (
      await tx.execute(sql`delete from ${memberCustomValues}
        where (member_id, field_id, ${WRITE_STAMP('updated_at')}) in (${decidedKeys(otherValues)})
        returning field_id`)
    ).rows.length;
  /*
   * The materialised memberships close rather than vanish (ADR 0025).
   * A segment's history is the community's record of its own shape, and an
   * erasure is owed the person's data — not a hole where a member count used
   * to be. What is left is two ids and a timestamp, which is what the member row
   * itself is after `redact_member()` has run. They close by the clock: now() is
   * when the erasure began to wait for its lock, and one can open after that. A status somebody set on the
   * membership (ADR 0036) is somebody's words about this person, so it goes.
   */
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
   * membership was open, so the whole of that life is compared.
   */
  if (scope.memberIds.length > 0) {
    const written = sql`(select max(a.created_at) from ${auditEvents} a
      where a.action = 'segment.member_status_changed'
        and a.subjects ->> 'segmentId' = sm.segment_id::text
        and a.subjects ->> 'memberId' = sm.member_id::text
        and a.created_at >= sm.entered_at
        and (sm.left_at is null or a.created_at <= sm.left_at))`;
    await tx.execute(sql`
      update ${segmentMemberships} sm set status = null, set_by_type = null, set_by_id = null, snoozed_until = null
      where (sm.status is not null or sm.snoozed_until is not null or sm.set_by_type is not null)
        and sm.member_id = any(${sql`array(select jsonb_array_elements_text(${JSON.stringify(scope.memberIds)}::jsonb))::uuid[]`})
        and case when ${written} is not null
          then ${scopeWhere(scope, sql`sm.member_id`, written)}
          else ${scopeOverlapsWhere(scope, sql`sm.member_id`, sql`sm.entered_at`, sql`coalesce(sm.left_at, clock_timestamp())`)}
        end
    `);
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
