/**
 * What an undone merge gives back (ADR 0023).
 *
 * `returnMemberLabels` decides whose each row is and moves it. This is the
 * rest: the segment memberships that follow, what the new members did not get,
 * and the events. The events come last, because they quote profiles, and until
 * those are rebuilt they still describe the merged person.
 */
import { SegmentFilterError } from '@ocmgr/core';
import {
  clockNow,
  type LabelChange,
  lockSegmentRows,
  lockWorkspace,
  type MergedSegmentChange,
  type MergedTagChange,
  recordLabelsNotCarried,
  returnMemberLabels,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { eq, inArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedGuard } from './erasedGuard.js';
import { addMemberDeltas, tagDeltas } from './event-deltas.js';
import {
  recordMembersUpdatedByKind,
  recordMergedSegmentChanges,
  recordMergedTagChanges,
} from './events-hooks.js';
import { carriedIn, carriedMoves, finishMoves, splitMemberships } from './segment-carried.js';
import { segmentPredicate } from './segment-filter.js';
import { evaluateSegmentsFor } from './segment-membership.js';
import { type MergeFollowUps, returnFollowUps } from './segment-statuses.js';

const { customFields, identities, segments, tags } = schema;

export interface ReturnedLabelWork {
  /** Follow-up on filter matches, for the members that the filter matches again. */
  followUps: MergeFollowUps;
  announce: () => Promise<void>;
}
export const NOTHING_RETURNED: ReturnedLabelWork = {
  followUps: new Map(),
  announce: async () => {},
};

/**
 * Give back what earlier merges carried onto the members that just came apart,
 * and record what the new members did not get. `before` is what
 * `captureSplitMembership` read; every removal of links was made with
 * `labelsLater`. Runs under the exclusive lock, before the profiles are
 * rebuilt, because the rebuild evaluates segments. The rebuild takes
 * `followUps`, and the caller runs `announce` after it: that writes the events.
 */
export async function returnLabels(
  tx: TenantTx,
  before: ReadonlyMap<string, string>,
  options: { now?: Date; groupId?: string } = {},
): Promise<ReturnedLabelWork> {
  /** New member -> the member it came out of. */
  const source = new Map<string, string>();
  for (const ids of chunk([...before.keys()])) {
    const rows = await tx
      .select({ id: identities.id, memberId: identities.memberId })
      .from(identities)
      .where(inArray(identities.id, ids));
    for (const row of rows) {
      const from = before.get(row.id);
      if (from !== undefined && from !== row.memberId) source.set(row.memberId, from);
    }
  }
  if (source.size === 0) return NOTHING_RETURNED;
  const now = options.now ?? (await clockNow(tx));
  const members = [...new Set([...source.keys(), ...source.values()])];
  const erased = await erasedGuard(tx, members, 'drop');
  const returned = await returnMemberLabels(
    tx,
    members.filter((id) => !erased.has(id)),
    now,
    options.groupId === undefined ? {} : { groupId: options.groupId },
  );
  await splitMemberships(tx, source);
  const segmentChanges = await moveMemberships(tx, returned.segments, now);
  // Hand-set returns are complete, even when the label stayed put. An open
  // 'both' still has its hand-set reason. A closed filter stay can also
  // predate a filter clear, leaving no evaluation to consume its mark.
  await tx.execute(sql`
    update segment_memberships p set pending_for = null
    where p.pending_for is not null and p.pending_for = any(${sql.param(members)}::uuid[])
      and (p.kind = 'explicit' or (p.kind = 'both' and p.left_at is null)
        or exists (select from segments s where s.id = p.segment_id and s.definition = '{}'::jsonb))
  `);
  await recordLabelsNotCarried(
    tx,
    [...source].map(([newMemberId, from]) => ({ newMemberId, from })),
    now,
    options.groupId,
  );
  return {
    followUps: await returnFollowUps(
      tx,
      members.filter((id) => !erased.has(id)),
    ),
    announce: async () => {
      await recordMergedSegmentChanges(tx, segmentChanges, 'unmerged');
      await announce(tx, returned.tags, returned.customFields, now);
    },
  };
}

/**
 * Whether a segment has a filter, and whether an evaluation follows: it does
 * not for a filter that names a tag that is gone, or in a deleted segment.
 */
async function filterState(tx: TenantTx, id: string): Promise<'none' | 'works' | 'broken'> {
  const [row] = await tx
    .select({ definition: segments.definition, deletedAt: segments.deletedAt })
    .from(segments)
    .where(eq(segments.id, id));
  try {
    if (row === undefined || (await segmentPredicate(tx, row.definition ?? {})) === null)
      return 'none';
    return row.deletedAt === null ? 'works' : 'broken';
  } catch (error) {
    if (!(error instanceof SegmentFilterError)) throw error;
    return 'broken';
  }
}

/** The open memberships of the segments that a member got, or no longer has. */
async function moveMemberships(
  tx: TenantTx,
  { gone, arrived }: { gone: readonly LabelChange[]; arrived: readonly LabelChange[] },
  now: Date,
): Promise<MergedSegmentChange[]> {
  if (gone.length + arrived.length === 0) return [];
  await lockSegmentRows(tx, 'held');
  type Row = {
    id: string;
    segment_id: string;
    member_id: string;
    kind: MergedSegmentChange['kind'];
  };
  const changes: MergedSegmentChange[] = [];
  const note = (rows: readonly Row[], direction: MergedSegmentChange['direction']) => {
    for (const r of rows)
      changes.push({
        membershipId: r.id,
        segmentId: r.segment_id,
        memberId: r.member_id,
        kind: r.kind,
        direction,
        at: now,
      });
  };
  const bySegment = (rows: readonly LabelChange[]) => {
    const out = new Map<string, string[]>();
    for (const r of rows) out.set(r.key, [...(out.get(r.key) ?? []), r.memberId]);
    return [...out].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  for (const [segmentId, members] of bySegment(gone)) {
    const inSegment = sql`segment_id = ${segmentId}::uuid and left_at is null
      and member_id = any(${sql.param(members)}::uuid[])`;
    const filter = await filterState(tx, segmentId);
    // The filter can still hold them. The evaluation that follows decides, and
    // ends the membership when it does not. It passes over a filter that no
    // longer compiles: that one keeps the members that it had.
    if (filter !== 'none')
      await tx.execute(
        sql`update segment_memberships set kind = 'filter'
          where ${inSegment} and ${filter === 'works' ? sql`kind <> 'filter'` : sql`kind = 'both'`}`,
      );
    if (filter !== 'works')
      note(
        (
          await tx.execute<Row>(sql`
            update segment_memberships
            set pending_for = null, left_at = ${now}::timestamptz, left_reason = jsonb_build_object('by', 'unmerged')
            where ${inSegment} and kind <> 'filter' returning id, segment_id, member_id, kind`)
        ).rows,
        'left',
      );
  }
  for (const [segmentId, members] of bySegment(arrived)) {
    const moves = carriedIn(await carriedMoves(tx, members, [segmentId]), segmentId);
    const ids = sql`${sql.param(members)}::uuid[]`;
    await tx.execute(sql`
      update segment_memberships set kind = 'both'
      where segment_id = ${segmentId}::uuid and left_at is null and kind = 'filter'
        and member_id = any(${ids})`);
    const opened = (
      await tx.execute<Row>(sql`
          insert into segment_memberships (segment_id, member_id, kind, entered_at, entered_reason)
          select ${segmentId}::uuid, id, 'explicit', ${now}::timestamptz,
            jsonb_build_object('by', 'unmerged') || coalesce(
              ${JSON.stringify(moves.entering)}::jsonb -> id::text, '{}')
          from unnest(${ids}) as id
          on conflict do nothing
          returning id, segment_id, member_id, kind`)
    ).rows;
    await finishMoves(tx, moves, members, opened);
    note(opened, 'entered');
  }
  return changes;
}

/** Tags and custom values that arrived on members, left them or changed there. */
async function announce(
  tx: TenantTx,
  tagged: { gone: readonly LabelChange[]; arrived: readonly LabelChange[] },
  values: readonly LabelChange[],
  now: Date,
): Promise<void> {
  if (tagged.gone.length + tagged.arrived.length + values.length === 0) return;
  const names = new Map<string, string>();
  for (const ids of chunk([...new Set([...tagged.gone, ...tagged.arrived].map((c) => c.key))]))
    for (const row of await tx
      .select({ id: tags.id, name: tags.name })
      .from(tags)
      .where(inArray(tags.id, ids)))
      names.set(row.id, row.name);
  const keys = new Map<string, string>();
  for (const ids of chunk([...new Set(values.map((c) => c.key))]))
    for (const row of await tx
      .select({ id: customFields.id, key: customFields.key })
      .from(customFields)
      .where(inArray(customFields.id, ids)))
      keys.set(row.id, row.key);
  const change = (c: LabelChange): MergedTagChange => ({
    memberId: c.memberId,
    tagId: c.key,
    tagName: names.get(c.key) ?? '',
    at: now,
  });
  const left = tagged.gone.map(change);
  const arrived = tagged.arrived.map(change);
  await recordMergedTagChanges(tx, left, 'member.untagged');
  await recordMergedTagChanges(tx, arrived);

  const changed = new Map<string, Set<string>>();
  const deltas = new Map<string, MemberUpdateDeltas>();
  const note = (memberId: string, kind: string, delta: MemberUpdateDeltas) => {
    changed.set(memberId, (changed.get(memberId) ?? new Set<string>()).add(kind));
    addMemberDeltas(deltas, memberId, delta);
  };
  for (const c of left) note(c.memberId, 'tags', tagDeltas({ id: c.tagId, name: c.tagName }, true));
  for (const c of arrived)
    note(c.memberId, 'tags', tagDeltas({ id: c.tagId, name: c.tagName }, false));
  for (const c of values)
    note(c.memberId, 'custom_fields', { custom_fields: [keys.get(c.key) ?? ''].filter(Boolean) });
  await recordMembersUpdatedByKind(tx, changed, now, deltas);
}

/**
 * Give every label and note whose account is on another member now to that
 * member. An undone merge does this for the members that it takes apart. This
 * is for the ways that accounts part without it: a restored database whose
 * members were built again from its links, and a worker of an older release that
 * was still at work after the migration. Returns how many members it changed.
 */
export async function sendLabelsHome(
  tx: TenantTx,
  options: { now?: Date; announce?: boolean } = {},
): Promise<number> {
  const away = async () => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      with away as (
        ${sql.join(
          [
            'member_tags',
            'segment_members',
            'member_custom_values',
            'notes',
            'label_duplicates',
          ].map(
            (table) => sql`select l.member_id as was, i.member_id as holder
              from ${sql.raw(table)} l join identities i on i.id = l.origin_identity_id
              where i.member_id <> l.member_id`,
          ),
          sql` union `,
        )})
      select was as id from away union select holder from away`);
    const erased = await erasedGuard(
      tx,
      rows.map((r) => r.id),
      'drop',
    );
    return rows.flatMap((r) => (erased.has(r.id) ? [] : [r.id]));
  };
  // Nearly always none, and then nobody has to wait for a lock.
  if ((await away()).length < 2) return 0;
  await lockWorkspace(tx, 'exclusive', 'labels.home');
  const members = await away();
  if (members.length < 2) return 0;
  const now = options.now ?? (await clockNow(tx));
  const returned = await returnMemberLabels(tx, members, now, {
    reason: 'back to the member that has their account now',
  });
  const segmentChanges = await moveMemberships(tx, returned.segments, now);
  if (options.announce !== false) {
    await recordMergedSegmentChanges(tx, segmentChanges, 'unmerged');
    await announce(tx, returned.tags, returned.customFields, now);
    await evaluateSegmentsFor(tx, members, { now, by: 'labels.home' });
  }
  return members.length;
}
