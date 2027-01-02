/**
 * Which labels and notes are copies of an erased person.
 *
 * `erasureSubjects` answers "did this member id hold the person's accounts at
 * that moment". Labels need one more fact, because they move: a merge carries
 * them to the survivor, and an undone merge gives them back. A row is a copy of
 * the person when the member that it was on held the person's accounts at any
 * time that somebody wrote it:
 *
 * | Row | Writes |
 * |---|---|
 * | `member_tags`, `segment_members` | `created_at` |
 * | `segment_members` with a status | also each `segment.member_status_changed` of the member that it was on; with none, any moment of its life |
 * | `member_custom_values` | `updated_at`: a value holds only its latest content |
 * | `label_duplicates` | the same as the row that it holds |
 * | `notes` (with `note_revisions`) | `created_at`, `edited_at`, and every revision's `replaced_at` |
 *
 * A move is not a write: two people whose accounts were together for a time
 * keep their own rows when the other one is erased. The row says where it was
 * written (`origin_member_id`) and whose account it follows
 * (`origin_identity_id`), so the history of that account says where it was at
 * each later write (`trail`).
 *
 * Releases before those columns moved rows without them, and stamped a value
 * that they moved. For such a move the `member.labels_adopted` rows that list
 * the ids say where a row came from (`labelHistory`), and the move counts as a
 * write. Rows written before they listed ids say that some rows moved, not
 * which. A row that one of them may have carried onto a member at a moment that
 * member held the person's accounts cannot be told apart from one written
 * there; it is left where it is and listed in `unattributable` for the
 * erasure's audit row.
 *
 * A note goes with all its revisions: one record, some version of which was
 * written while its member held the person's accounts.
 *
 * The erased member's own tags, segment memberships and custom values all go,
 * whatever their dates (ADR 0023): they are the community's current opinion of
 * the member being erased. Its notes are history, and follow the rule like
 * everybody else's — a note written about somebody else on an id the erased
 * person later came to hold is that somebody's. Such a note, and such a
 * label, goes back to the member that holds that somebody's accounts now,
 * when the log can say which one (`labelRestorations`).
 */
import { sql } from 'drizzle-orm';
import {
  accountsHeldAtMany,
  type ErasureScope,
  type ErasureWindow,
  identityWindows,
  SKEW_MS,
  scopeCovers,
  scopeCoversMoved,
  scopeOverlaps,
} from './erasure-subjects.js';
import { followUpCovered } from './follow-ups.js';
import {
  auditEvents,
  type FollowUpPart,
  identities,
  members as memberRows,
} from './schema/index.js';
import type { TenantTx } from './tenant.js';

export type LabelKind = 'tags' | 'segments' | 'customFields' | 'notes';

/**
 * A row's write time in microseconds: `created_at` for a tag or a
 * membership, `updated_at` for a value. The erasure removes a row only while
 * it still carries the stamp it decided on, so a tag removed and added again —
 * a new row with the same key — is not taken for the one that was attributed.
 */
export const WRITE_STAMP = (column: string) =>
  sql.raw(`(extract(epoch from ${column}) * 1000000)::bigint`);

export interface AttributedLabels {
  tags: { memberId: string; tagId: string; stamp: string }[];
  segments: { memberId: string; segmentId: string; stamp: string }[];
  /** Memberships of somebody else with a status from before them that is about the person. */
  statuses: { memberId: string; segmentId: string; stamp: string }[];
  customValues: { memberId: string; fieldId: string; stamp: string }[];
  notes: string[];
  /** Rows that wait behind another member's label (`label_duplicates`), by id. */
  duplicates: string[];
  /** The same as `statuses`, for memberships that wait, by id. */
  duplicateStatuses: string[];
  /**
   * The spans in which a member showed a tag or a segment listed here, wherever
   * the row was then. A CRM, warehouse or analytics record sent in that time
   * names it, whether or not the member held the person's accounts. Nothing else
   * about that member is a copy, so these spans never join the scope's. Only
   * those that the scope does not have.
   */
  shown: ErasureWindow[];
  /** Every merge and undo that moved a row of these members. */
  moves: CarriedMove[];
  /** Rows a `labels_adopted` row without listed ids may have carried; see the header. */
  unattributable: { memberId: string; kind: LabelKind; auditId: string }[];
  /**
   * Rows on the `wholesale` members that the rule alone does not attribute to
   * the person, and the member and moment their content was written against
   * — what `labelRestorations` reads to give them back.
   */
  retained: RetainedLabel[];
}

/** A row on an erased member written about somebody else; see `labelRestorations`. */
export interface RetainedLabel {
  kind: LabelKind;
  memberId: string;
  /** The tag, segment or field id, or the note's own id. */
  key: string;
  /**
   * Every moment the row was written, and the member it was written against
   * then: its creation on its first member, and each later write (an edit, a
   * status, a move by an older release) on whichever member held it.
   */
  writes: { member: string; at: Date }[];
}

export interface CarriedMove {
  auditId: string;
  from: string;
  to: string;
  at: number;
  /** `undefined` for every kind on a row written before ids were listed. */
  ids: Partial<Record<LabelKind, Set<string>>>;
  legacy: boolean;
  /** The rows say themselves where they were written: `labelHistory` is not for them. */
  tracked: boolean;
  /** To the member that has the row's account, after an undone merge. */
  returned: boolean;
  /** It shows in the place of a row that came with another merge, which an erasure took. */
  replaced: boolean;
}

/**
 * Every `member.labels_adopted` move out of the starting members, followed to
 * wherever the rows went. Complete rather than capped: a round
 * only follows members it has not reached before, so the walk ends when the
 * log runs out of new ones — however long the chain of merges is. A fixed
 * number of rounds would silently stop at an intermediate member and leave
 * the rows past it unread.
 */
async function carriedMoves(tx: TenantTx, start: readonly string[]): Promise<CarriedMove[]> {
  const seen = new Set<string>();
  const members = new Set(start);
  const out: CarriedMove[] = [];
  let frontier = [...members];
  while (frontier.length > 0) {
    const probes = frontier.flatMap((id) => [{ moves: [{ from: id }] }, { moves: [{ to: id }] }]);
    // Through `audit_events_label_snapshot_idx`, as the snapshot erasure does.
    const rows = (
      await tx.execute<{ id: string; subjects: unknown; created_at: Date }>(sql`
        select id, subjects, created_at from audit_events
        where action = 'member.labels_adopted'
          and subjects @> any(array(select jsonb_array_elements(${JSON.stringify(probes)}::jsonb)))
      `)
    ).rows;
    const next: string[] = [];
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const moves = ((row.subjects as { moves?: unknown })?.moves ?? []) as Record<
        string,
        unknown
      >[];
      for (const m of moves) {
        const move = carriedMove(row.id, row.created_at, m);
        if (!move) continue;
        out.push(move);
        // A row carried off a member in scope is followed to wherever it went.
        if (members.has(move.from) && !members.has(move.to)) {
          members.add(move.to);
          next.push(move.to);
        }
      }
    }
    frontier = next;
  }
  return out;
}

/** One move of a `member.labels_adopted` row, or nothing when it names no pair. */
function carriedMove(
  auditId: string,
  at: Date,
  m: Record<string, unknown>,
): CarriedMove | undefined {
  if (typeof m.from !== 'string' || typeof m.to !== 'string') return undefined;
  const legacy = !Array.isArray(m.tags);
  const ids: CarriedMove['ids'] = {};
  const list = (value: unknown) =>
    (Array.isArray(value) ? (value as unknown[]) : []).filter(
      (x): x is string => typeof x === 'string',
    );
  if (!legacy)
    for (const kind of ['tags', 'segments', 'customFields', 'notes'] as const)
      ids[kind] = new Set(list(m[kind]));
  return {
    auditId,
    from: m.from,
    to: m.to,
    at: new Date(at).getTime(),
    ids,
    legacy,
    tracked: m.tracked === true,
    returned: m.returned === true,
    replaced: m.replaced === true,
  };
}

/**
 * Where a row was before the columns of `label-origins.ts`, newest first:
 * `[member, since]` pairs back to its first member. `current` is the member
 * that it was on at the end of that time. Each move is followed at most once,
 * so the walk ends with the moves (two at one instant can point at each other),
 * not at a fixed depth.
 */
function labelHistory(
  kind: LabelKind,
  key: string,
  current: string,
  createdAt: number,
  moves: readonly CarriedMove[],
): { member: string; since: number | null }[] {
  const out: { member: string; since: number | null }[] = [];
  let holder = current;
  let bound = Number.POSITIVE_INFINITY;
  const used = new Set<CarriedMove>();
  for (;;) {
    let carried: CarriedMove | undefined;
    for (const m of moves) {
      if (m.tracked || used.has(m) || m.to !== holder || m.at < createdAt || m.at > bound) continue;
      if (!m.ids[kind]?.has(key)) continue;
      if (carried === undefined || m.at > carried.at) carried = m;
    }
    if (carried === undefined) break;
    used.add(carried);
    out.push({ member: holder, since: carried.at });
    holder = carried.from;
    bound = carried.at;
  }
  out.push({ member: holder, since: null });
  return out;
}

/** The member that a row was on at `at`, in the time that `chain` covers. */
function holderAt(chain: ReturnType<typeof labelHistory>, at: number): string {
  for (const link of chain) if (link.since === null || at >= link.since) return link.member;
  return (chain.at(-1) as { member: string }).member;
}

/**
 * Every tag, explicit segment membership, custom value and note that is a copy
 * of the erased person, by key. `wholesale` members' tags, memberships and
 * values are all listed (see the header).
 */
export async function attributedLabels(
  tx: TenantTx,
  scope: ErasureScope,
  wholesale: readonly string[],
): Promise<AttributedLabels> {
  const out: AttributedLabels = {
    tags: [],
    segments: [],
    statuses: [],
    customValues: [],
    notes: [],
    duplicates: [],
    duplicateStatuses: [],
    shown: [],
    moves: [],
    unattributable: [],
    retained: [],
  };
  if (scope.memberIds.length === 0 && wholesale.length === 0) return out;
  const moves = await carriedMoves(tx, scope.memberIds);
  out.moves = moves;
  const members = [
    ...new Set([...scope.memberIds, ...wholesale, ...moves.flatMap((m) => [m.from, m.to])]),
  ];
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(members)}::jsonb))::uuid[]`;
  const whole = new Set(wholesale);

  /** What a row says about itself, wherever it is. */
  interface Row {
    memberId: string;
    key: string;
    /** The account that it follows, and the member that it was written on. */
    origin: string | null;
    writtenOn: string | null;
    /** It waits behind another row of `memberId`. */
    waits?: true;
  }
  /** Where each account that a row follows has been, oldest first. */
  const spans = new Map<string, { member: string; from: number; to: number }[]>();
  const follow = async (rows: readonly { origin: string | null }[]) => {
    const wanted = [
      ...new Set(rows.flatMap((r) => (r.origin === null || spans.has(r.origin) ? [] : [r.origin]))),
    ];
    for (const id of wanted) spans.set(id, []);
    for (const w of await identityWindows(tx, wanted))
      spans.get(w.identityId)?.push({
        member: w.memberId,
        // Without the margin that the windows of a scope have.
        from: w.from === null ? Number.NEGATIVE_INFINITY : w.from.getTime() + SKEW_MS,
        to: w.to === null ? Number.POSITIVE_INFINITY : w.to.getTime() - SKEW_MS,
      });
    for (const id of wanted) spans.get(id)?.sort((a, b) => a.from - b.from || a.to - b.to);
  };
  /**
   * Where a row was. It was on the member that it was written on until that
   * member's accounts went to another one, and with its account from then on.
   */
  const trail = (kind: LabelKind, row: Row, createdAt: Date) => {
    const base = row.writtenOn ?? row.memberId;
    const chain = labelHistory(kind, row.key, base, createdAt.getTime(), moves);
    const route = row.origin === null ? [] : (spans.get(row.origin) ?? []);
    const first = route.findIndex((s) => s.member === base && s.to >= createdAt.getTime());
    /** When it left `base`; at no time that the log knows of when undefined. */
    const left = first === -1 ? undefined : (route[first]?.to as number);
    return {
      chain,
      base,
      left,
      /** Two members at the instant of a move. */
      at: (at: number): string[] => {
        if (row.writtenOn === null) return [holderAt(chain, at)];
        if (left === undefined) return [...new Set([holderAt(chain, at), row.memberId])];
        return [
          ...new Set([
            ...(at <= left ? [holderAt(chain, at)] : []),
            ...route
              .slice(first + 1)
              .filter((s) => s.from <= at && at <= s.to)
              .map((s) => s.member),
          ]),
        ];
      },
    };
  };
  type Trail = ReturnType<typeof trail>;
  /** The moves of older releases, which count as writes. */
  const carries = ({ chain }: Trail) =>
    chain.flatMap(({ member, since }) => (since === null ? [] : [{ member, at: new Date(since) }]));
  // Written on a member it has left since: dated against that member's spans.
  const covers = (row: Row, member: string, at: Date) =>
    member === row.memberId && row.waits === undefined
      ? scopeCovers(scope, member, at)
      : scopeCoversMoved(scope, member, at);
  /** The copies that a sink can have named, with the time each was written. */
  const copies: { kind: 'tags' | 'segments'; row: Row; created: Date }[] = [];
  const shownIn = ({ kind, row, created }: (typeof copies)[number]): ErasureWindow[] => {
    const { chain, left } = trail(kind, row, created);
    const end = row.writtenOn === null ? undefined : left;
    const spansOf = chain.map((link, i) => ({
      member: link.member,
      from: link.since ?? created.getTime(),
      to: i === 0 ? (end ?? Number.POSITIVE_INFINITY) : (chain[i - 1]?.since as number),
    }));
    if (row.writtenOn !== null) {
      const route = row.origin === null ? [] : (spans.get(row.origin) ?? []);
      if (left === undefined)
        spansOf.push({
          member: row.memberId,
          from: created.getTime(),
          to: Number.POSITIVE_INFINITY,
        });
      // With its account since it left, as `trail` reads it.
      else spansOf.push(...route.filter((s) => s.from >= left));
    }
    return (
      spansOf
        // Behind another label, it does not show where it is now.
        .filter(
          (s) => !(row.waits && s.member === row.memberId && s.to === Number.POSITIVE_INFINITY),
        )
        .map(({ member, from, to }) => ({
          memberId: member,
          from: new Date(from - SKEW_MS),
          to: Number.isFinite(to) ? new Date(to + SKEW_MS) : null,
        }))
    );
  };
  const decide = (
    kind: LabelKind,
    row: Row,
    where: Trail,
    createdAt: Date,
    writes: readonly Date[],
  ): boolean => {
    const { chain } = where;
    if (covers(row, chain.at(-1)?.member as string, createdAt)) return true;
    for (const carry of carries(where)) if (covers(row, carry.member, carry.at)) return true;
    for (const at of writes)
      if (where.at(at.getTime()).some((member) => covers(row, member, at))) return true;
    // A pre-listing move onto a member in the chain, after the row was
    // written, that would have made it a copy had it carried this row.
    for (const [i, link] of chain.entries()) {
      // The end of this member's tenure is where the newer link began.
      const bound =
        i === 0 ? (where.left ?? Number.POSITIVE_INFINITY) : (chain[i - 1]?.since as number);
      for (const m of moves) {
        if (!m.legacy || m.to !== link.member || m.at < createdAt.getTime() || m.at > bound)
          continue;
        if (!scopeCovers(scope, m.to, new Date(m.at)) && !scopeCovers(scope, m.from, createdAt))
          continue;
        out.unattributable.push({ memberId: row.memberId, kind, auditId: m.auditId });
        return false;
      }
    }
    return false;
  };

  /**
   * A wholesale member's row goes whatever the rule says (see the header);
   * the rule is still asked, so a row it does not attribute can be given back
   * to whoever it was written about. A row the rule cannot read
   * is not listed for restoration: it is removed, and a note stays.
   */
  const retain = (
    kind: LabelKind,
    row: Row,
    writes: () => RetainedLabel['writes'],
    attributed: () => boolean,
  ): boolean => {
    const flagged = out.unattributable.length;
    if (attributed()) return true;
    if (out.unattributable.length > flagged) {
      if (whole.has(row.memberId) && kind !== 'notes') out.unattributable.length = flagged;
      return false;
    }
    if (whole.has(row.memberId))
      out.retained.push({ kind, memberId: row.memberId, key: row.key, writes: writes() });
    return false;
  };
  /** A row's writes as `RetainedLabel.writes` lists them; `later` are its edits. */
  const writesOf =
    (where: Trail, createdAt: Date, later: readonly Date[]) => (): RetainedLabel['writes'] => [
      { member: where.chain.at(-1)?.member as string, at: createdAt },
      ...carries(where),
      ...later.flatMap((at) => where.at(at.getTime()).map((member) => ({ member, at }))),
    ];

  /** Rows that wait behind a label. */
  const waiting = (
    await tx.execute<{
      id: string;
      member_id: string;
      tag_id: string | null;
      segment_id: string | null;
      field_id: string | null;
      origin: string | null;
      written_on: string | null;
      created_at: string;
      updated_at: string | null;
      status: string | null;
      has_status: boolean;
    }>(sql`
      select id, member_id, tag_id, segment_id, field_id, origin_identity_id as origin,
        coalesce(label ->> 'origin_member_id', from_member_id::text) as written_on,
        label ->> 'created_at' as created_at, label ->> 'updated_at' as updated_at,
        label ->> 'status' as status,
        coalesce(label ->> 'status', label ->> 'snoozed_until', label ->> 'set_by_type') is not null
          as has_status
      from label_duplicates where member_id = any(${list})`)
  ).rows;
  const rowOf = (
    r: { member_id: string; origin: string | null; written_on: string | null },
    key: string,
  ): Row => ({ memberId: r.member_id, key, origin: r.origin, writtenOn: r.written_on });
  for (const r of waiting) {
    const written = new Date(r.updated_at ?? r.created_at);
    const kind = r.tag_id !== null ? 'tags' : 'customFields';
    const row: Row = { ...rowOf(r, r.tag_id ?? r.field_id ?? ''), waits: true };
    const copy = r.segment_id === null && decide(kind, row, trail(kind, row, written), written, []);
    if (copy && kind === 'tags') copies.push({ kind, row, created: written });
    if (copy || whole.has(r.member_id)) out.duplicates.push(r.id);
  }

  const tags = (
    await tx.execute<{
      member_id: string;
      tag_id: string;
      origin: string | null;
      written_on: string | null;
      created_at: Date;
      stamp: string;
    }>(
      sql`select member_id, tag_id, origin_identity_id as origin, origin_member_id as written_on,
          created_at, ${WRITE_STAMP('created_at')}::text as stamp
        from member_tags where member_id = any(${list})`,
    )
  ).rows;
  for (const r of tags) {
    const created = new Date(r.created_at);
    const row = rowOf(r, r.tag_id);
    const where = trail('tags', row, created);
    const copy = retain('tags', row, writesOf(where, created, []), () =>
      decide('tags', row, where, created, []),
    );
    if (copy) copies.push({ kind: 'tags', row, created });
    if (copy || whole.has(r.member_id))
      out.tags.push({ memberId: r.member_id, tagId: r.tag_id, stamp: r.stamp });
  }

  const segments = (
    await tx.execute<{
      member_id: string;
      segment_id: string;
      origin: string | null;
      written_on: string | null;
      created_at: Date;
      stamp: string;
      status: string | null;
      has_status: boolean;
    }>(
      sql`select member_id, segment_id, origin_identity_id as origin, origin_member_id as written_on, status,
          created_at, ${WRITE_STAMP('created_at')}::text as stamp,
          (status is not null or snoozed_until is not null or set_by_type is not null) as has_status
        from segment_members where member_id = any(${list})`,
    )
  ).rows;
  /*
   * A hand-added member's status lives on its `segment_members` row (ADR
   * 0036), so setting one is a write of that row: somebody's words about
   * whoever the member held then. Each `segment.member_status_changed` row
   * naming the member the membership was on, from the membership's creation on,
   * is a write at that moment, like a note's edit. While a membership of
   * another account shows or waits on a member, a status set there goes on the
   * member's own membership (`setSegmentMemberStatus`), so it is no write of
   * this one. A status with no such row
   * (one written before those rows were) may have been written at any moment
   * of the membership's life, so the whole of it is compared, as
   * `clearMemberLabels` compares a materialised status.
   */
  const statusWrites = new Map<string, { at: number; kept: boolean }[]>();
  if ([...segments, ...waiting].some((r) => r.has_status)) {
    const changes = (
      await tx.execute<{
        member_id: string;
        segment_id: string;
        created_at: Date;
        kept: boolean;
      }>(sql`
        select a.subjects ->> 'memberId' as member_id, a.subjects ->> 'segmentId' as segment_id,
          a.created_at,
          a.before ->> 'status' is not distinct from a.after ->> 'status' as kept
        from audit_events a
        where a.action = 'segment.member_status_changed'
          and a.subjects ->> 'memberId' = any(array(select jsonb_array_elements_text(${JSON.stringify(members)}::jsonb)))
      `)
    ).rows;
    for (const c of changes) {
      const key = `${c.member_id}|${c.segment_id}`;
      statusWrites.set(key, [
        ...(statusWrites.get(key) ?? []),
        { at: new Date(c.created_at).getTime(), kept: c.kept },
      ]);
    }
  }
  const rated = [...segments, ...waiting].filter((r) => r.segment_id !== null && r.has_status);
  await follow(rated);
  /** The account that each member stands for: a status set there is about it. */
  const anchors = new Map<string, string | null>();
  const passed = [
    ...new Set(
      rated
        .flatMap((r) => (r.origin === null ? [] : (spans.get(r.origin) ?? [])))
        .map((s) => s.member),
    ),
  ];
  if (passed.length > 0)
    for (const m of (
      await tx.execute<{ id: string; anchor: string | null }>(sql`
        select id, anchor_identity_id as anchor from members where id = any(${sql.param(passed)}::uuid[])`)
    ).rows)
      anchors.set(m.id, m.anchor);
  /** The status of a filter's membership, which goes on one that somebody adds by hand. */
  const { quotes } = rated.some((r) => r.status !== null)
    ? await statusHistory(tx, scope, moves)
    : { quotes: () => false };
  /** When the status of a membership was set, and whether it says something about the person. */
  const membership = (row: Row, hasStatus: boolean, hasText: boolean, created: Date) => {
    const where = trail('segments', row, created);
    const { chain, base, left } = where;
    const own = (member: string, at: number) =>
      row.origin === null ||
      (member === base && (left === undefined || at <= left)) ||
      anchors.get(member) === row.origin;
    const members = new Set([
      ...chain.map((link) => link.member),
      row.memberId,
      ...(row.origin === null ? [] : (spans.get(row.origin) ?? []).map((s) => s.member)),
    ]);
    const writes = hasStatus
      ? [...members].flatMap((member) =>
          (statusWrites.get(`${member}|${row.key}`) ?? []).filter(
            // The status a person set while adding them commits with the row.
            ({ at }) =>
              at >= created.getTime() - SKEW_MS &&
              where.at(Math.max(at, created.getTime())).includes(member) &&
              (chain.some((link) => link.member === member) || own(member, at)),
          ),
        )
      : [];
    const statuses = writes.map(({ at }) => new Date(at));
    // The filter's membership had it before somebody added the member by hand:
    // `older` says whose it is, and the row by hand is only as old as it says.
    const earlier =
      hasText &&
      (statusWrites.get(`${base}|${row.key}`) ?? []).some(
        ({ at }) => at < created.getTime() - SKEW_MS,
      );
    const unrecordedStatus = hasStatus && statuses.length === 0 && !earlier;
    const end = row.writtenOn === null ? undefined : (left ?? undefined);
    return {
      statuses,
      where,
      /** The status is older than the membership, and about the person. */
      older: () =>
        writes.every((w) => w.kept) &&
        quotes(chain.at(-1)?.member as string, row.key, new Date(created.getTime() - 1)),
      copy: () =>
        decide('segments', row, where, created, statuses) ||
        (unrecordedStatus &&
          chain.some((link, i) =>
            scopeOverlaps(
              scope,
              link.member,
              link.since === null ? created : new Date(link.since),
              i === 0
                ? end === undefined || !Number.isFinite(end)
                  ? null
                  : new Date(end)
                : new Date(chain[i - 1]?.since as number),
            ),
          )),
    };
  };
  for (const r of waiting)
    if (r.segment_id !== null && !whole.has(r.member_id)) {
      const row: Row = { ...rowOf(r, r.segment_id), waits: true };
      const { copy, older } = membership(
        row,
        r.has_status,
        r.status !== null,
        new Date(r.created_at),
      );
      if (copy()) {
        out.duplicates.push(r.id);
        copies.push({ kind: 'segments', row, created: new Date(r.created_at) });
      } else if (r.status !== null && older()) out.duplicateStatuses.push(r.id);
    }
  for (const r of segments) {
    const created = new Date(r.created_at);
    const row = rowOf(r, r.segment_id);
    const {
      statuses,
      where,
      older,
      copy: attributed,
    } = membership(row, r.has_status, r.status !== null, created);
    const copy = retain('segments', row, writesOf(where, created, statuses), attributed);
    if (copy) copies.push({ kind: 'segments', row, created });
    if (copy || whole.has(r.member_id))
      out.segments.push({ memberId: r.member_id, segmentId: r.segment_id, stamp: r.stamp });
    else if (r.status !== null && older())
      out.statuses.push({ memberId: r.member_id, segmentId: r.segment_id, stamp: r.stamp });
  }

  const values = (
    await tx.execute<{
      member_id: string;
      field_id: string;
      origin: string | null;
      written_on: string | null;
      created_at: Date;
      updated_at: Date;
      stamp: string;
    }>(
      sql`select member_id, field_id, origin_identity_id as origin, origin_member_id as written_on,
          created_at, updated_at, ${WRITE_STAMP('updated_at')}::text as stamp
        from member_custom_values where member_id = any(${list})`,
    )
  ).rows;
  /*
   * A value holds only its latest content, so it counts from `updated_at`: what
   * the field said before that is gone, and so is whoever that was about. A
   * merge keeps the stamp. Before `label_duplicates` a merge wrote its own time
   * there, so such a value counts from its creation, on the member it was on.
   */
  const stampedByMerge = (key: string, memberId: string, updatedAt: number) =>
    moves.some(
      (m) =>
        !m.tracked &&
        m.to === memberId &&
        m.at === updatedAt &&
        (m.legacy || m.ids.customFields?.has(key) === true),
    );
  for (const r of values) {
    const updated = new Date(r.updated_at);
    const row = rowOf(r, r.field_id);
    const stamped = stampedByMerge(row.key, row.writtenOn ?? row.memberId, updated.getTime());
    const written = stamped ? new Date(r.created_at) : updated;
    const later = stamped ? [updated] : [];
    const where = trail('customFields', row, written);
    const copy = retain('customFields', row, writesOf(where, written, later), () =>
      decide('customFields', row, where, written, later),
    );
    if (copy || whole.has(r.member_id))
      out.customValues.push({ memberId: r.member_id, fieldId: r.field_id, stamp: r.stamp });
  }

  const notes = (
    await tx.execute<{
      id: string;
      member_id: string;
      origin: string | null;
      written_on: string | null;
      created_at: Date;
      edited_at: Date | null;
      replaced: string[] | null;
    }>(sql`
      select n.id, n.member_id, n.origin_identity_id as origin, n.origin_member_id as written_on, n.created_at, n.edited_at,
        (select jsonb_agg(r.replaced_at) from note_revisions r where r.note_id = n.id) as replaced
      from notes n
      where n.member_id = any(${list}) and n.redacted_at is null
    `)
  ).rows;
  const edits = new Map(
    notes.map((r) => [
      r.id,
      [...(r.edited_at === null ? [] : [r.edited_at]), ...(r.replaced ?? [])].map(
        (at) => new Date(at),
      ),
    ]),
  );
  await follow(notes.filter((r) => (edits.get(r.id) ?? []).length > 0));
  for (const r of notes) {
    const writes = edits.get(r.id) ?? [];
    const created = new Date(r.created_at);
    const row = rowOf(r, r.id);
    const where = trail('notes', row, created);
    if (
      retain('notes', row, writesOf(where, created, writes), () =>
        decide('notes', row, where, created, writes),
      )
    )
      out.notes.push(r.id);
  }
  await follow(copies.map((c) => c.row));
  out.shown = joinWindows(copies.flatMap(shownIn)).filter(
    (w) =>
      !scope.windows.some(
        (known) =>
          known.memberId === w.memberId &&
          (known.from === null || (w.from !== null && known.from <= w.from)) &&
          (known.to === null || (w.to !== null && known.to >= w.to)),
      ),
  );
  return out;
}

/** The same spans, those of one member that touch each other as one. */
function joinWindows(windows: readonly ErasureWindow[]): ErasureWindow[] {
  const start = (w: ErasureWindow) => w.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const end = (w: ErasureWindow) => w.to?.getTime() ?? Number.POSITIVE_INFINITY;
  const out: ErasureWindow[] = [];
  for (const w of [...windows].sort(
    (a, b) => a.memberId.localeCompare(b.memberId) || start(a) - start(b),
  )) {
    const last = out.at(-1);
    if (last?.memberId !== w.memberId || start(w) > end(last)) out.push({ ...w });
    else if (end(w) > end(last)) last.to = w.to;
  }
  return out;
}

interface QuotedStatus {
  id: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
}

/** These members, and every member that a label of theirs can have come from by `at`. */
export function earlierHolders(
  moves: readonly CarriedMove[],
  start: readonly string[],
  at: Date,
): string[] {
  const seen = new Set(start);
  for (const id of seen)
    for (const m of moves) if (m.to === id && m.at <= at.getTime()) seen.add(m.from);
  return [...seen];
}

/**
 * The statuses that somebody set on segment memberships, for the texts that
 * outlive them: an edit names the status that it replaced, and a membership that
 * ended keeps its last one.
 *
 * `quotes` says whether the status that showed on a member at a moment can be
 * about the person. The latest edit before it decides, on the member that the
 * membership was on then, and the moves that carried it say where that was. Two
 * moves at one instant can both have put it there, or one can have taken another
 * membership away: then it can be about the person when any of them was. An edit
 * of the snooze alone carries the status on.
 *
 * `apart` leaves out the arrivals of memberships that show or wait on the member
 * beside its own: the question is about the status of its own then.
 *
 * `quoted` has the edits that were not about the person, but that name a status
 * which was, without it.
 */
export async function statusHistory(
  tx: TenantTx,
  scope: ErasureScope,
  carried: readonly CarriedMove[],
): Promise<{
  quoted: QuotedStatus[];
  quotes: (
    member: string,
    segment: string,
    at: Date,
    apart?: (arrival: CarriedMove) => boolean,
  ) => boolean;
}> {
  const members = [...new Set([...scope.memberIds, ...carried.flatMap((m) => [m.from, m.to])])];
  const { rows } = await tx.execute<{
    id: string;
    member: string;
    segment: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    reason: string | null;
    created_at: Date;
  }>(sql`
    select a.id, a.subjects ->> 'memberId' as member, a.subjects ->> 'segmentId' as segment,
      a.before, a.after, a.reason, a.created_at
    from audit_events a
    where a.action = 'segment.member_status_changed'
      and (a.subjects ->> 'memberId' = any(${sql.param(members)}::text[])
        -- One on another member can name a status that was written on these.
        or a.before -> 'statusFrom' ->> 'member' = any(${sql.param(members)}::text[]))
    order by a.created_at, a.id`);
  const quoted: QuotedStatus[] = [];
  /** Edits so far, oldest first, and whether the status that each left is about the person. */
  const edits = new Map<string, { at: number; copy: boolean }[]>();
  const arrivals = carried.filter((m) => (m.ids.segments?.size ?? 0) > 0);
  /** Whether a status that showed on `member` just before `until` can be about the person. */
  const quotes = (
    member: string,
    segment: string,
    until: number,
    strict = false,
    followed: ReadonlySet<CarriedMove> = new Set(),
    held = false,
    apart: (arrival: CarriedMove) => boolean = () => false,
  ): boolean => {
    const last = (edits.get(`${member}|${segment}`) ?? []).filter((e) => e.at <= until).at(-1);
    const earlier = arrivals.filter(
      (m) =>
        !followed.has(m) &&
        // One undo makes its moves together: no row makes two of them.
        !(m.returned && [...followed].some((f) => f.auditId === m.auditId)) &&
        (strict ? m.at < until : m.at <= until) &&
        m.ids.segments?.has(segment),
    );
    // Each membership that went home from here takes its own arrival with it. One
    // that somebody took off here did not go: its status stayed.
    const came: CarriedMove[] = [];
    for (const m of earlier
      .filter((m) => m.to === member || (m.returned && m.from === member))
      .sort((a, b) => a.at - b.at || Number(a.to === member) - Number(b.to === member)))
      if (m.to === member) {
        if (m.replaced) came.pop();
        came.push(m);
      } else came.pop();
    const into = came.filter((m) => !apart(m));
    const latest = into.reduce((max, m) => Math.max(max, m.at), Number.NEGATIVE_INFINITY);
    if (last !== undefined && last.at >= latest && last.copy) return true;
    if (last !== undefined && last.at > latest) return false;
    const overlaps =
      held ||
      scopeOverlaps(
        scope,
        member,
        Number.isFinite(latest) ? new Date(latest) : null,
        new Date(until),
      );
    // With no edit on record, it can be from any time on these members.
    if (into.length === 0) return overlaps;
    return into
      .filter((m) => m.at === latest)
      .some((m) => {
        const next = new Set([...followed, m]);
        return [false, true].some((before) =>
          quotes(m.from, segment, m.at, before, next, overlaps),
        );
      });
  };
  for (const row of rows) {
    const at = new Date(row.created_at);
    const place = `${row.member}|${row.segment}`;
    const own = scopeCovers(scope, row.member, at);
    // A status that came with a merge or an undo says where it was written.
    const from = row.before?.statusFrom as Omit<FollowUpPart, 'account'> | undefined;
    const copy =
      from === undefined
        ? quotes(row.member, row.segment, at.getTime())
        : followUpCovered(scope, from);
    // Also when both were blanked already: this edit kept what was there.
    const kept = copy && (row.after?.status ?? null) === (row.before?.status ?? null);
    // The history of a member that is no more goes as a whole. What its status
    // became elsewhere does not: only what was written while the person was there.
    const theirs = own && scopeCoversMoved(scope, row.member, at);
    edits.set(place, [...(edits.get(place) ?? []), { at: at.getTime(), copy: theirs || kept }]);
    // One about the person goes as a whole, with the other snapshots.
    if (own || !copy || (row.before?.status ?? null) === null) continue;
    quoted.push({
      id: row.id,
      before: { ...row.before, status: null },
      after: kept ? { ...row.after, status: null } : row.after,
      reason: row.reason,
    });
  }
  return {
    quoted,
    quotes: (member, segment, at, apart) =>
      quotes(member, segment, at.getTime(), false, new Set(), false, apart),
  };
}

/** Rows to move off an erased member, by id, and the member they go to. */
export interface LabelRestoration {
  from: string;
  to: string;
  tags: string[];
  segments: string[];
  customFields: string[];
  notes: string[];
}

/**
 * Rows on an erased member to give back to the person they were written
 * about, and to whom.
 *
 * After an id swap — a wrong merge undone, and the surviving id handed to the
 * side that lost the merge — the erased person can hold an id whose earlier
 * notes, tags, memberships and values were written about the other person
 * while it held only theirs. The rule leaves those rows the other person's,
 * but on the erased id they would stay as notes on an erased record, and the
 * erased member's own labels go wholesale (ADR 0023). So a row the rule does
 * not attribute is restored to the member that holds, now, the accounts its
 * content was written against: the accounts each member it was written on
 * held when it was written there (`accountsHeldAtMany`) — its creation, each
 * carry, each edit or status — or for a value rewritten since its last carry,
 * the accounts its member held at the rewrite.
 *
 * Only when that answer is one active, unerased member other than the erased
 * one, for every write together: a row written (created, carried, edited)
 * while its member held two other people's accounts who are two members now,
 * or whose member's history the log cannot read at one of those moments,
 * stays where the erasure leaves it — a note on the erased id, a label erased
 * with it. Ids only.
 */
export async function labelRestorations(
  tx: TenantTx,
  scope: ErasureScope,
  labels: AttributedLabels,
): Promise<LabelRestoration[]> {
  if (labels.retained.length === 0) return [];
  const mine = new Set(scope.accounts);
  /*
   * Every (member, moment) any retained row was written at, answered in one
   * pass (`accountsHeldAtMany`): the membership log is read and
   * the accounts walked once per erasure, not once per moment, and the
   * members holding those accounts now are read in one statement.
   */
  const keyOf = (member: string, at: Date) => `${member}|${at.getTime()}`;
  const pairs = new Map<string, { memberId: string; at: Date }>();
  for (const row of labels.retained)
    for (const write of row.writes)
      pairs.set(keyOf(write.member, write.at), { memberId: write.member, at: write.at });
  const asked = [...pairs.entries()];
  const answers = await accountsHeldAtMany(
    tx,
    asked.map(([, q]) => q),
  );
  const held = new Map<string, string[] | undefined>();
  for (const [i, [key]] of asked.entries())
    held.set(
      key,
      answers[i]?.filter((id) => !mine.has(id)),
    );
  const accounts = [...new Set([...held.values()].flatMap((ids) => ids ?? []))];
  const memberNow = new Map<string, string>();
  if (accounts.length > 0)
    for (const r of (
      await tx.execute<{ id: string; member_id: string }>(sql`
        select i.id, i.member_id from ${identities} i
        where i.id = any(array(select jsonb_array_elements_text(${JSON.stringify(accounts)}::jsonb))::uuid[])
      `)
    ).rows)
      memberNow.set(r.id, r.member_id);
  /** The members holding, now, the accounts `member` held at `at`; `undefined` when the log cannot say. */
  const holdersOf = (member: string, at: Date): string[] | undefined => {
    const ids = held.get(keyOf(member, at));
    if (ids === undefined) return undefined;
    return [
      ...new Set(ids.map((id) => memberNow.get(id)).filter((m): m is string => m !== undefined)),
    ];
  };
  const eligible = new Map<string, boolean>();
  const isEligible = async (member: string): Promise<boolean> => {
    if (scope.erased.includes(member)) return false;
    if (!eligible.has(member)) {
      const [row] = (
        await tx.execute<{ ok: boolean }>(sql`
          select m.status = 'active' and not exists (
            select 1 from ${auditEvents} a
            where a.action = 'member.redacted' and a.subjects ->> 'memberId' = ${member}
          ) as ok
          from ${memberRows} m where m.id = ${member}::uuid
        `)
      ).rows;
      eligible.set(member, row?.ok === true);
    }
    return eligible.get(member) === true;
  };
  /**
   * One active, unerased member every write of the row names now, or none.
   *
   * An account on an erased member now is nobody's: the
   * erasures that reached it took its values, and the window it opened on
   * the member it sat beside closed at that erasure. The person's own are
   * `mine`; what else is left is a valueless twin an earlier erasure redacted,
   * still on the holder this erasure tombstones, so it names nobody to give a
   * row back to. Without this, a row written about the live account beside
   * such a twin would name two members, the holder and the live account's,
   * and go with the holder it was never about.
   */
  const targetOf = async (row: RetainedLabel): Promise<string | undefined> => {
    const named = new Set<string>();
    for (const write of row.writes) {
      const now = holdersOf(write.member, write.at);
      if (now === undefined) return undefined;
      for (const id of now) if (await isEligible(id)) named.add(id);
    }
    const [only] = named;
    return named.size === 1 ? only : undefined;
  };
  const out = new Map<string, LabelRestoration>();
  for (const row of labels.retained) {
    const to = await targetOf(row);
    if (to === undefined || to === row.memberId) continue;
    const pair = `${row.memberId}|${to}`;
    let restoration = out.get(pair);
    if (restoration === undefined) {
      restoration = { from: row.memberId, to, tags: [], segments: [], customFields: [], notes: [] };
      out.set(pair, restoration);
    }
    restoration[row.kind].push(row.key);
  }
  return [...out.values()];
}

/** `labels` without the rows `restorations` give back: what the erasure removes. */
export function withoutRestored(
  labels: AttributedLabels,
  restorations: readonly LabelRestoration[],
): AttributedLabels {
  const gone = (kind: LabelKind) =>
    new Set(restorations.flatMap((r) => r[kind].map((key) => `${r.from}|${key}`)));
  const tags = gone('tags');
  const segments = gone('segments');
  const values = gone('customFields');
  return {
    ...labels,
    tags: labels.tags.filter((r) => !tags.has(`${r.memberId}|${r.tagId}`)),
    segments: labels.segments.filter((r) => !segments.has(`${r.memberId}|${r.segmentId}`)),
    customValues: labels.customValues.filter((r) => !values.has(`${r.memberId}|${r.fieldId}`)),
  };
}
