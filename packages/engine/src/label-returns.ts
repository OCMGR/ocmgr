/**
 * What an undone merge gives back (ADR 0023).
 *
 * A merge moves the notes, tags, segment memberships and custom values of the
 * member that loses its id, and `member.labels_adopted` names every row that
 * it moved. When a person undoes the merge, those rows go back with the
 * accounts they came with. A row belongs to the member id that it was written
 * on, and a merged id names its original account (`member-anchor.ts`), so the
 * row goes to whoever holds that account now.
 *
 * What was written while the accounts were together stays with the member that
 * keeps its id: nothing says which of them it was about. A custom value that
 * somebody replaced in that time is such a row. A label that both had is one
 * row on the merged member, and both have it again. Rows that merges moved before
 * the audit trail named them stay too.
 */
import {
  type AdoptedMove,
  adoptMemberLabels,
  type CarriedMove,
  copyHeldLabels,
  type DiscardedLabels,
  type LabelCopy,
  type LabelKind,
  labelOrigin,
  type MergedTagChange,
  movesOnto,
  recordLabelsNotCarried,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import type { MemberUpdateDeltas } from '@ocmgr/events';
import { inArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedGuard } from './erasedGuard.js';
import { addMemberDeltas, tagDeltas } from './event-deltas.js';
import {
  recordMembersUpdatedByKind,
  recordMergedSegmentChanges,
  recordMergedTagChanges,
} from './events-hooks.js';
import { resolveMemberIds } from './member-resolution.js';

const { customFields, identities } = schema;
const KINDS = ['tags', 'segments', 'customFields', 'notes'] as const;
const TABLES = {
  tags: { table: 'member_tags', key: 'tag_id', written: 'created_at' },
  segments: { table: 'segment_members', key: 'segment_id', written: 'created_at' },
  customFields: { table: 'member_custom_values', key: 'field_id', written: 'updated_at' },
  notes: { table: 'notes', key: 'id', written: 'created_at' },
} as const;

/** The rows of one kind that a merge named and that are on these members now. */
async function rowsOn(
  tx: TenantTx,
  kind: LabelKind,
  memberIds: readonly string[],
  moves: readonly CarriedMove[],
  dropped: readonly Dropped[],
) {
  const keys = new Set([
    ...moves.flatMap((m) => [...(m.ids[kind] ?? [])]),
    ...dropped.filter((d) => d.kind === kind).map((d) => d.key),
  ]);
  if (keys.size === 0) return [];
  const { table, key, written } = TABLES[kind];
  const rows = await tx.execute<{ member: string; key: string; written: Date }>(sql`
    select member_id as member, ${sql.raw(key)} as key, ${sql.raw(written)} as written
    from ${sql.raw(table)}
    where member_id = any(${sql.param([...memberIds])}::uuid[])
      and ${sql.raw(key)} = any(${sql.param([...keys])}::uuid[])`);
  return rows.rows.map((r) => ({
    member: r.member,
    key: r.key,
    written: new Date(r.written).getTime(),
  }));
}

/** A tag, segment or custom value that a merge dropped, and where it was written. */
interface Dropped {
  move: CarriedMove;
  kind: 'tags' | 'segments' | 'customFields';
  key: string;
  origin: string;
  /** The status or the custom value that went with it. */
  value: string | null;
}

/** Every row that these merges dropped, newest merge first, and once for each origin. */
function droppedRows(
  moves: readonly CarriedMove[],
  discarded: ReadonlyMap<string, DiscardedLabels>,
): Dropped[] {
  const out: Dropped[] = [];
  for (const move of moves) {
    const after = discarded.get(move.auditId);
    const mine = (e: { from?: string; to?: string }) => e.from === move.from && e.to === move.to;
    const add = (kind: Dropped['kind'], key: string, writtenAt: number, value: string | null) =>
      out.push({
        move,
        kind,
        key,
        value,
        origin: labelOrigin(kind, key, move.from, writtenAt, moves, move.at),
      });
    for (const [key, at] of move.held.tags) add('tags', key, at, null);
    for (const [key, at] of move.held.segments) {
      const quoted = after?.statusesKept?.find((e) => mine(e) && e.segment_id === key);
      add('segments', key, at, quoted?.loser ?? null);
    }
    for (const e of after?.kept ?? [])
      if (mine(e) && e.fieldId && typeof e.loser === 'string')
        add('customFields', e.fieldId, move.written.get(e.fieldId) ?? 0, e.loser);
  }
  out.sort((x, y) => y.move.at - x.move.at);
  const seen = new Set<string>();
  return out.filter((d) => {
    const row = `${d.kind}|${d.origin}|${d.key}`;
    return !seen.has(row) && seen.add(row);
  });
}

/**
 * The rows among `dropped` that an earlier undo gave back already: since that
 * merge, the account moved to a new member, or got the row where it stayed. A
 * later merge, or an undo that had no place for the row, has its own record.
 */
async function givenBefore(
  tx: TenantTx,
  dropped: readonly Dropped[],
  moves: readonly CarriedMove[],
  created: ReadonlySet<string>,
): Promise<Set<Dropped>> {
  const out = new Set(
    dropped.filter((d) =>
      moves.some(
        (m) =>
          m.returned &&
          m.from === d.origin &&
          m.at > d.move.at &&
          m.ids[d.kind]?.has(d.key) === true,
      ),
    ),
  );
  if (dropped.length === 0) return out;
  const anchors = new Map<string, string>();
  for (const ids of chunk([...new Set(dropped.map((d) => d.origin))])) {
    const rows = await tx
      .select({ id: schema.members.id, anchor: schema.members.anchorIdentityId })
      .from(schema.members)
      .where(inArray(schema.members.id, ids));
    for (const r of rows) if (r.anchor !== null) anchors.set(r.id, r.anchor);
  }
  const left = await tx.execute<{ account: string; at: Date }>(sql`
    select account, max(a.created_at) as at
    from audit_events a
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(a.subjects -> 'moves') = 'array' then a.subjects -> 'moves' else '[]' end) move
      cross join lateral jsonb_array_elements_text(
        case when jsonb_typeof(move -> 'identities') = 'array' then move -> 'identities' else '[]' end) account
    where a.action in ('member.split', 'identity.split')
      and a.created_at > ${new Date(Math.min(...dropped.map((d) => d.move.at)))}::timestamptz
      and account = any(${sql.param([...new Set(anchors.values())])}::text[])
      and not move ->> 'to' = any(${sql.param([...created])}::text[])
    group by account`);
  const last = new Map(left.rows.map((r) => [r.account, new Date(r.at).getTime()]));
  for (const d of dropped) if ((last.get(anchors.get(d.origin) ?? '') ?? 0) > d.move.at) out.add(d);
  return out;
}

/**
 * Give back what earlier merges carried onto the members that just came apart,
 * and record what the new members did not get. `before` is what
 * `captureSplitMembership` read; every removal of links was made with
 * `labelsLater`. Runs under the exclusive lock, before the profiles are
 * rebuilt, because the rebuild evaluates segments.
 */
export async function returnLabels(
  tx: TenantTx,
  before: ReadonlyMap<string, string>,
  options: { now?: Date; groupId?: string } = {},
): Promise<void> {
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
  if (source.size === 0) return;
  const now = options.now ?? new Date();
  await giveBack(tx, source, now, options.groupId);
  await recordLabelsNotCarried(
    tx,
    [...source].map(([newMemberId, from]) => ({ newMemberId, from })),
    now,
  );
}

async function giveBack(
  tx: TenantTx,
  source: ReadonlyMap<string, string>,
  now: Date,
  groupId?: string,
): Promise<void> {
  const sources = [...new Set(source.values())];
  const { moves, discarded } = await movesOnto(tx, sources);
  if (moves.length === 0) return;
  const holders = await resolveMemberIds(tx, [...new Set(moves.map((m) => m.from))], 'omit');
  const erased = await erasedGuard(tx, [...source.keys(), ...sources], 'drop');
  /** The member that a merged id names now, when it is part of this undo. */
  const holder = (id: string): string | undefined => {
    const now = holders.get(id);
    return now !== undefined && !erased.has(now) && (source.has(now) || sources.includes(now))
      ? now
      : undefined;
  };
  if (!moves.some((m) => source.has(holder(m.from) ?? ''))) return;

  const returns = new Map<
    string,
    { from: string; to: string; returned: true; only: Record<LabelKind, string[]> }
  >();
  const dropped = droppedRows(moves, discarded);
  /** `kind|member|key` of the rows that are there, and of the ones that go. */
  const present = new Set<string>();
  const going = new Set<string>();
  for (const kind of KINDS)
    for (const row of await rowsOn(tx, kind, sources, moves, dropped)) {
      const at = `${kind}|${row.member}|${row.key}`;
      present.add(at);
      const to = holder(labelOrigin(kind, row.key, row.member, row.written, moves));
      if (to === undefined || source.get(to) !== row.member) continue;
      going.add(at);
      const entry = returns.get(to) ?? {
        from: row.member,
        to,
        returned: true as const,
        only: { tags: [], segments: [], customFields: [], notes: [] },
      };
      entry.only[kind].push(row.key);
      returns.set(to, entry);
    }

  /*
   * A merge drops the second of two equal labels. Its person gets a copy, also
   * when they stay and the row that stood for both goes. A tag or a segment
   * that somebody took off since the merge is gone for both.
   */
  const wanted = dropped.filter((d) => {
    const to = holder(d.origin);
    if (to === undefined) return false;
    const from = source.get(to);
    const at = `${d.kind}|${from ?? to}|${d.key}`;
    return from === undefined ? going.has(at) : d.kind === 'customFields' || present.has(at);
  });
  const given = await givenBefore(tx, wanted, moves, new Set(source.keys()));
  // Newest merge first: what was on the member last wins.
  const copies = new Map<string, LabelCopy>();
  for (const d of wanted) {
    if (given.has(d)) continue;
    const to = holder(d.origin) as string;
    const pair = `${d.move.at}|${d.origin}|${to}`;
    const copy = copies.get(pair) ?? {
      from: d.origin,
      to,
      tags: [],
      segments: [],
      customFields: [],
    };
    if (d.kind === 'tags') copy.tags.push(d.key);
    else if (d.kind === 'segments') copy.segments.push({ id: d.key, status: d.value });
    else copy.customFields.push({ id: d.key, value: d.value as string, at: new Date(d.move.at) });
    copies.set(pair, copy);
  }
  if (returns.size + copies.size === 0) return;

  const adopted = await adoptMemberLabels(tx, [...returns.values()], now, {
    reason: 'an undone merge: back to the accounts they came with',
    ...(groupId === undefined ? {} : { groupId }),
  });
  const copied = await copyHeldLabels(tx, [...copies.values()], now, groupId);
  await recordMergedSegmentChanges(
    tx,
    [...adopted.segmentChanges, ...copied.segmentChanges],
    'unmerged',
  );
  await announce(tx, adopted.moves, adopted.tagChanges, copied, now);
}

/** Tags and custom values that arrived on the new members and left the old ones. */
async function announce(
  tx: TenantTx,
  moves: readonly AdoptedMove[],
  returned: readonly MergedTagChange[],
  copied: { tagChanges: readonly MergedTagChange[]; fields: { memberId: string; ids: string[] }[] },
  now: Date,
): Promise<void> {
  const from = new Map(moves.map((m) => [m.to, m.from]));
  const left = returned.map((c) => ({ ...c, memberId: from.get(c.memberId) as string }));
  const arrived = [...returned, ...copied.tagChanges];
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
  const values = [
    ...moves.flatMap((m) => [
      { memberId: m.from, ids: m.customFields },
      { memberId: m.to, ids: m.customFields },
    ]),
    ...copied.fields,
  ].filter((v) => v.ids.length > 0);
  const keys = new Map<string, string>();
  for (const ids of chunk([...new Set(values.flatMap((v) => v.ids))]))
    for (const f of await tx
      .select({ id: customFields.id, key: customFields.key })
      .from(customFields)
      .where(inArray(customFields.id, ids)))
      keys.set(f.id, f.key);
  for (const v of values)
    note(v.memberId, 'custom_fields', {
      custom_fields: v.ids.flatMap((id) => keys.get(id) ?? []),
    });
  await recordMembersUpdatedByKind(tx, changed, now, deltas);
}
