/**
 * Which labels and notes are copies of an erased person.
 *
 * `erasureSubjects` answers "did this member id hold the person's accounts at
 * that moment". Labels need one more fact, because they move: a merge carries
 * the loser's tags, explicit segment memberships, custom values and notes onto
 * the survivor, and a split carries none of them back (ADR 0023). A tag that
 * came with the loser keeps its `created_at`, so its date alone says when it
 * was written on the *loser*, not when it arrived on the member it is on now.
 *
 * So a label row's history is read back the way an account's is: from the
 * member it is on now, through the `member.labels_adopted` rows that carried
 * it (which name the ids they carried), to the member it was written on.
 * It is a copy of the person when any write in that history is:
 *
 * | Row | Writes |
 * |---|---|
 * | `member_tags`, `segment_members` | written on its first member at `created_at`; written onto each member a merge carried it to, at the merge |
 * | `segment_members` with a status | the same, and each `segment.member_status_changed` naming a member it was on, at its time; with none, any moment of its life |
 * | `member_custom_values` | its current value at `updated_at` alone when rewritten since its last carry; otherwise the same as a tag, and `updated_at` (a merge stamps `updated_at` too) |
 * | `notes` (with `note_revisions`) | the same, and each edit — `edited_at`, and every revision's `replaced_at` — against whichever member it was on then |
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
 *
 * `member.labels_adopted` rows written before they listed ids say that some
 * rows moved, not which. A row that one of them may have carried onto a
 * member at a moment that member held the person's accounts cannot be told
 * apart from one written there; it is left where it is and listed
 * in `unattributable` for the erasure's audit row.
 */
import { sql } from 'drizzle-orm';
import {
  accountsHeldAtMany,
  type ErasureScope,
  SKEW_MS,
  scopeCovers,
  scopeOverlaps,
} from './erasure-subjects.js';
import { auditEvents, identities, members as memberRows } from './schema/index.js';
import type { TenantTx } from './tenant.js';

export type LabelKind = 'tags' | 'segments' | 'customFields' | 'notes';

/**
 * A row's write time in microseconds: `created_at` for a tag or a
 * membership, `updated_at` for a value. The erasure's second transaction
 * removes a row only while it still carries the stamp the first one decided
 * on, so a tag removed and added again in between — a new row
 * with the same key — is not taken for the one that was attributed.
 */
export const WRITE_STAMP = (column: string) =>
  sql.raw(`(extract(epoch from ${column}) * 1000000)::bigint`);

export interface AttributedLabels {
  tags: { memberId: string; tagId: string; stamp: string }[];
  segments: { memberId: string; segmentId: string; stamp: string }[];
  customValues: { memberId: string; fieldId: string; stamp: string }[];
  notes: string[];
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
   * then: its creation on its first member, each carry onto the member that
   * received it, and each later write (an edit, a status, a rewrite) on
   * whichever member held it.
   */
  writes: { member: string; at: Date }[];
}

interface CarriedMove {
  auditId: string;
  from: string;
  to: string;
  at: number;
  /** `undefined` for every kind on a row written before ids were listed. */
  ids: Partial<Record<LabelKind, Set<string>>>;
  legacy: boolean;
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
        if (typeof m.from !== 'string' || typeof m.to !== 'string') continue;
        const legacy = !Array.isArray(m.tags);
        const ids: CarriedMove['ids'] = {};
        if (!legacy)
          for (const kind of ['tags', 'segments', 'customFields', 'notes'] as const)
            ids[kind] = new Set(
              (Array.isArray(m[kind]) ? (m[kind] as unknown[]) : []).filter(
                (x): x is string => typeof x === 'string',
              ),
            );
        out.push({
          auditId: row.id,
          from: m.from,
          to: m.to,
          at: new Date(row.created_at).getTime(),
          ids,
          legacy,
        });
        // A row carried off a member in scope is followed to wherever it went.
        if (members.has(m.from) && !members.has(m.to)) {
          members.add(m.to);
          next.push(m.to);
        }
      }
    }
    frontier = next;
  }
  return out;
}

/**
 * Where a row was, newest first: `[member, since]` pairs back to its first
 * member. Each move is followed at most once, so the walk ends with the moves
 * (two at one instant can point at each other), not at a fixed depth.
 */
function history(
  kind: LabelKind,
  key: string,
  current: string,
  createdAt: number,
  moves: readonly CarriedMove[],
): { member: string; since: number | null; carriedBy?: CarriedMove }[] {
  const out: { member: string; since: number | null; carriedBy?: CarriedMove }[] = [];
  let holder = current;
  let bound = Number.POSITIVE_INFINITY;
  const used = new Set<CarriedMove>();
  for (;;) {
    let carried: CarriedMove | undefined;
    for (const m of moves) {
      if (used.has(m) || m.to !== holder || m.at < createdAt || m.at > bound) continue;
      if (!m.ids[kind]?.has(key)) continue;
      if (carried === undefined || m.at > carried.at) carried = m;
    }
    if (carried === undefined) break;
    used.add(carried);
    out.push({ member: holder, since: carried.at, carriedBy: carried });
    holder = carried.from;
    bound = carried.at;
  }
  out.push({ member: holder, since: null });
  return out;
}

function holderAt(chain: ReturnType<typeof history>, at: number): string {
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
    customValues: [],
    notes: [],
    unattributable: [],
    retained: [],
  };
  if (scope.memberIds.length === 0 && wholesale.length === 0) return out;
  const moves = await carriedMoves(tx, scope.memberIds);
  const members = [
    ...new Set([...scope.memberIds, ...wholesale, ...moves.flatMap((m) => [m.from, m.to])]),
  ];
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(members)}::jsonb))::uuid[]`;
  const whole = new Set(wholesale);

  const decide = (
    kind: LabelKind,
    key: string,
    memberId: string,
    createdAt: Date,
    writes: Date[],
  ): boolean => {
    const chain = history(kind, key, memberId, createdAt.getTime(), moves);
    const origin = chain.at(-1)?.member as string;
    if (scopeCovers(scope, origin, createdAt)) return true;
    for (const link of chain)
      if (
        link.carriedBy !== undefined &&
        scopeCovers(scope, link.member, new Date(link.carriedBy.at))
      )
        return true;
    for (const at of writes) if (scopeCovers(scope, holderAt(chain, at.getTime()), at)) return true;
    // A pre-listing move onto a member in the chain, after the row was
    // written, that would have made it a copy had it carried this row.
    for (const [i, link] of chain.entries()) {
      // The end of this member's tenure is where the newer link began.
      const bound = i === 0 ? Number.POSITIVE_INFINITY : (chain[i - 1]?.since as number);
      for (const m of moves) {
        if (!m.legacy || m.to !== link.member || m.at < createdAt.getTime() || m.at > bound)
          continue;
        if (!scopeCovers(scope, m.to, new Date(m.at)) && !scopeCovers(scope, m.from, createdAt))
          continue;
        out.unattributable.push({ memberId, kind, auditId: m.auditId });
        return false;
      }
    }
    return false;
  };

  /**
   * A wholesale member's row goes whatever the rule says (see the header);
   * the rule is still asked, so a row it does not attribute can be given back
   * to whoever it was written about. A row the rule cannot read
   * is not listed for restoration: it is removed.
   */
  const retain = (
    kind: LabelKind,
    key: string,
    memberId: string,
    writes: () => RetainedLabel['writes'],
    attributed: () => boolean,
  ): boolean => {
    const flagged = out.unattributable.length;
    if (attributed()) return true;
    if (out.unattributable.length > flagged) {
      if (whole.has(memberId)) out.unattributable.length = flagged;
      return false;
    }
    if (whole.has(memberId)) out.retained.push({ kind, memberId, key, writes: writes() });
    return false;
  };
  /** A row's writes as `RetainedLabel.writes` lists them; `later` are its edits. */
  const writesOf =
    (kind: LabelKind, key: string, memberId: string, createdAt: Date, later: readonly Date[]) =>
    (): RetainedLabel['writes'] => {
      const chain = history(kind, key, memberId, createdAt.getTime(), moves);
      return [
        { member: chain.at(-1)?.member as string, at: createdAt },
        ...chain.flatMap((link) =>
          link.carriedBy === undefined
            ? []
            : [{ member: link.member, at: new Date(link.carriedBy.at) }],
        ),
        ...later.map((at) => ({ member: holderAt(chain, at.getTime()), at })),
      ];
    };

  const tags = (
    await tx.execute<{ member_id: string; tag_id: string; created_at: Date; stamp: string }>(
      sql`select member_id, tag_id, created_at, ${WRITE_STAMP('created_at')}::text as stamp
        from member_tags where member_id = any(${list})`,
    )
  ).rows;
  for (const r of tags) {
    const created = new Date(r.created_at);
    const copy = retain(
      'tags',
      r.tag_id,
      r.member_id,
      writesOf('tags', r.tag_id, r.member_id, created, []),
      () => decide('tags', r.tag_id, r.member_id, created, []),
    );
    if (copy || whole.has(r.member_id))
      out.tags.push({ memberId: r.member_id, tagId: r.tag_id, stamp: r.stamp });
  }

  const segments = (
    await tx.execute<{
      member_id: string;
      segment_id: string;
      created_at: Date;
      stamp: string;
      has_status: boolean;
    }>(
      sql`select member_id, segment_id, created_at, ${WRITE_STAMP('created_at')}::text as stamp,
          (status is not null or snoozed_until is not null or set_by_type is not null) as has_status
        from segment_members where member_id = any(${list})`,
    )
  ).rows;
  /*
   * A hand-added member's status lives on its `segment_members` row (ADR
   * 0036), so setting one is a write of that row: somebody's words about
   * whoever the member held then. Each `segment.member_status_changed` row
   * naming a member the membership was on, from the membership's creation on,
   * is a write at that moment, like a note's edit. A status with no such row
   * (one written before those rows were) may have been written at any moment
   * of the membership's life, so the whole of it is compared, as
   * `clearMemberLabels` compares a materialised status.
   */
  const statusWrites = new Map<string, number[]>();
  if (segments.some((r) => r.has_status)) {
    const changes = (
      await tx.execute<{ member_id: string; segment_id: string; created_at: Date }>(sql`
        select a.subjects ->> 'memberId' as member_id, a.subjects ->> 'segmentId' as segment_id, a.created_at
        from audit_events a
        where a.action = 'segment.member_status_changed'
          and a.subjects ->> 'memberId' = any(array(select jsonb_array_elements_text(${JSON.stringify(members)}::jsonb)))
      `)
    ).rows;
    for (const c of changes) {
      const key = `${c.member_id}|${c.segment_id}`;
      statusWrites.set(key, [...(statusWrites.get(key) ?? []), new Date(c.created_at).getTime()]);
    }
  }
  for (const r of segments) {
    const created = new Date(r.created_at);
    const chain = history('segments', r.segment_id, r.member_id, created.getTime(), moves);
    const statuses = r.has_status
      ? chain
          .flatMap((link) => statusWrites.get(`${link.member}|${r.segment_id}`) ?? [])
          // The status a person set while adding them commits with the row.
          .filter((at) => at >= created.getTime() - SKEW_MS)
          .map((at) => new Date(at))
      : [];
    const unrecordedStatus = r.has_status && statuses.length === 0;
    const copy = retain(
      'segments',
      r.segment_id,
      r.member_id,
      writesOf('segments', r.segment_id, r.member_id, created, statuses),
      () =>
        decide('segments', r.segment_id, r.member_id, created, statuses) ||
        (unrecordedStatus &&
          chain.some((link, i) =>
            scopeOverlaps(
              scope,
              link.member,
              link.since === null ? created : new Date(link.since),
              i === 0 ? null : new Date(chain[i - 1]?.since as number),
            ),
          )),
    );
    if (copy || whole.has(r.member_id))
      out.segments.push({ memberId: r.member_id, segmentId: r.segment_id, stamp: r.stamp });
  }

  const values = (
    await tx.execute<{
      member_id: string;
      field_id: string;
      created_at: Date;
      updated_at: Date;
      stamp: string;
    }>(
      sql`select member_id, field_id, created_at, updated_at, ${WRITE_STAMP('updated_at')}::text as stamp
        from member_custom_values where member_id = any(${list})`,
    )
  ).rows;
  /*
   * A value holds only its latest content. Rewritten on the
   * member it is on after the last merge that carried it there — `updated_at`
   * later than that carry, or than its creation when nothing carried it — the
   * value is that rewrite and nothing older: dated by `updated_at` alone,
   * against the member it is on. A carry stamps `updated_at` with its own
   * instant, so a value not rewritten since is dated like a tag, its last
   * carry included. A pre-listing move onto the member since then may be what
   * stamped `updated_at`, so that case keeps the full reading and its flag.
   */
  const rewrite = (key: string, memberId: string, createdAt: Date, updatedAt: Date) => {
    const chain = history('customFields', key, memberId, createdAt.getTime(), moves);
    const since = chain[0]?.carriedBy?.at ?? createdAt.getTime();
    return (
      updatedAt.getTime() > since &&
      !moves.some((m) => m.legacy && m.to === memberId && m.at >= since)
    );
  };
  for (const r of values) {
    const created = new Date(r.created_at);
    const updated = new Date(r.updated_at);
    const rewritten = rewrite(r.field_id, r.member_id, created, updated);
    const copy = retain(
      'customFields',
      r.field_id,
      r.member_id,
      rewritten
        ? () => [{ member: r.member_id, at: updated }]
        : writesOf('customFields', r.field_id, r.member_id, created, [updated]),
      () =>
        rewritten
          ? scopeCovers(scope, r.member_id, updated)
          : decide('customFields', r.field_id, r.member_id, created, [updated]),
    );
    if (copy || whole.has(r.member_id))
      out.customValues.push({ memberId: r.member_id, fieldId: r.field_id, stamp: r.stamp });
  }

  const notes = (
    await tx.execute<{
      id: string;
      member_id: string;
      created_at: Date;
      edited_at: Date | null;
      replaced: string[] | null;
    }>(sql`
      select n.id, n.member_id, n.created_at, n.edited_at,
        (select jsonb_agg(r.replaced_at) from note_revisions r where r.note_id = n.id) as replaced
      from notes n
      where n.member_id = any(${list}) and n.redacted_at is null
    `)
  ).rows;
  for (const r of notes) {
    const writes = [
      ...(r.edited_at === null ? [] : [new Date(r.edited_at)]),
      ...(r.replaced ?? []).map((d) => new Date(d)),
    ];
    const created = new Date(r.created_at);
    const flagged = out.unattributable.length;
    if (decide('notes', r.id, r.member_id, created, writes)) out.notes.push(r.id);
    else if (whole.has(r.member_id) && out.unattributable.length === flagged)
      out.retained.push({
        kind: 'notes',
        memberId: r.member_id,
        key: r.id,
        writes: writesOf('notes', r.id, r.member_id, created, writes)(),
      });
  }
  return out;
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

/** `audit_events` ids of the `member.labels_adopted` rows naming any of `members`. */
async function labelMovesNamingRows(
  tx: TenantTx,
  members: readonly string[],
): Promise<{ id: string; subjects: unknown; created_at: Date }[]> {
  if (members.length === 0) return [];
  const probes = members.flatMap((id) => [{ moves: [{ from: id }] }, { moves: [{ to: id }] }]);
  // Through `audit_events_label_snapshot_idx`, as `carriedMoves` reads them.
  return (
    await tx.execute<{ id: string; subjects: unknown; created_at: Date }>(sql`
      select id, subjects, created_at from audit_events
      where action = 'member.labels_adopted'
        and subjects @> any(array(select jsonb_array_elements(${JSON.stringify(probes)}::jsonb)))
    `)
  ).rows;
}

/**
 * The label moves an erasure's first transaction knew of, for the members
 * its attributed rows on other ids are on: what `rebaseAttributedLabels`
 * reads the moves made since against. Ids only.
 */
export async function labelMovesNaming(
  tx: TenantTx,
  labels: AttributedLabels,
  erased: readonly string[],
): Promise<string[]> {
  const own = new Set(erased);
  const members = [
    ...new Set(
      [...labels.tags, ...labels.segments, ...labels.customValues]
        .map((r) => r.memberId)
        .filter((id) => !own.has(id)),
    ),
  ].sort();
  return (await labelMovesNamingRows(tx, members)).map((r) => r.id).sort();
}

/**
 * Where the rows the first transaction attributed on other ids are now.
 * Between the erasure's two transactions a merge can carry
 * such a row onto another member, and a row of the same key and the same
 * stamp can be carried onto the member the attributed one was removed from.
 * Removed by (member, key, stamp) as they were decided, the first would stay
 * where the merge put it and the second, somebody else's, would go. So each
 * row is followed through the `member.labels_adopted` moves recorded since
 * (`known` are the ones the first transaction read): a row a move carried
 * goes from where it is now (a carried value with the carry's stamp, which a
 * carry writes), and a key a move carried onto the row's member after it was
 * decided is the carried row, not the decided one, which was removed before:
 * that one is left alone. The erased members' own rows go wholesale anyway.
 */
export async function rebaseAttributedLabels(
  tx: TenantTx,
  labels: AttributedLabels,
  erased: readonly string[],
  known: readonly string[],
): Promise<AttributedLabels> {
  const own = new Set(erased);
  const tracked = new Set(
    [...labels.tags, ...labels.segments, ...labels.customValues]
      .map((r) => r.memberId)
      .filter((id) => !own.has(id)),
  );
  if (tracked.size === 0) return labels;
  const seen = new Set(known);
  const moves: {
    from: string;
    to: string;
    at: number;
    ids: Partial<Record<LabelKind, Set<string>>>;
  }[] = [];
  let frontier = [...tracked];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const row of await labelMovesNamingRows(tx, frontier)) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const listed = ((row.subjects as { moves?: unknown })?.moves ?? []) as Record<
        string,
        unknown
      >[];
      for (const m of listed) {
        if (typeof m.from !== 'string' || typeof m.to !== 'string') continue;
        const ids: Partial<Record<LabelKind, Set<string>>> = {};
        for (const kind of ['tags', 'segments', 'customFields'] as const)
          ids[kind] = new Set(
            (Array.isArray(m[kind]) ? (m[kind] as unknown[]) : []).filter(
              (x): x is string => typeof x === 'string',
            ),
          );
        moves.push({ from: m.from, to: m.to, at: new Date(row.created_at).getTime(), ids });
        if (tracked.has(m.from) && !tracked.has(m.to)) {
          tracked.add(m.to);
          next.push(m.to);
        }
      }
    }
    frontier = next;
  }
  if (moves.length === 0) return labels;
  moves.sort((a, b) => a.at - b.at);
  const rebase = <T extends { memberId: string; stamp: string }>(
    rows: readonly T[],
    kind: 'tags' | 'segments' | 'customFields',
    key: (r: T) => string,
  ): T[] =>
    rows.flatMap((r) => {
      if (own.has(r.memberId)) return [r];
      let at = r.memberId;
      let stamp = r.stamp;
      let carried = false;
      for (const m of moves)
        if (m.from === at && m.ids[kind]?.has(key(r))) {
          at = m.to;
          carried = true;
          // A carry rewrites a value's `updated_at` with its own instant.
          if (kind === 'customFields') stamp = String(BigInt(m.at) * 1000n);
        }
      if (!carried && moves.some((m) => m.to === r.memberId && m.ids[kind]?.has(key(r)))) return [];
      return [{ ...r, memberId: at, stamp }];
    });
  return {
    ...labels,
    tags: rebase(labels.tags, 'tags', (r) => r.tagId),
    segments: rebase(labels.segments, 'segments', (r) => r.segmentId),
    customValues: rebase(labels.customValues, 'customFields', (r) => r.fieldId),
  };
}
