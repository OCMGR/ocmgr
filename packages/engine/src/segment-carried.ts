/**
 * Accounts that move between people are not people joining or leaving.
 *
 * A merge closes the memberships of the member that goes away and opens them on
 * the survivor. Undoing it closes those and opens them again on a new member.
 * The rows are all kept, so that the history can say what happened, and each
 * one that only carries somebody on is marked:
 *
 * - `entered_reason.since`, on a row that continues another: when that person
 *   really entered. `from` names the member whose row it continues.
 * - `left_reason.moved`, on a row that a merge opened and its undoing closed.
 *
 * Rows that a merge moves by hand-set membership also say `by: 'merged'` or
 * `by: 'unmerged'`, and older ones say only that. Counts, cards and outcomes
 * leave all of them out (`carriedSql`), and the date that somebody entered is
 * the first one (`enteredSinceSql`). `analytics.segment_memberships` follows
 * the same marks.
 *
 * Only pending_for says a move still awaits evaluation. A closed row can
 * supply an entry, an open one a departure. We never rewrite an entry.
 * If two people merge into one survivor and just one leaves, the survivor
 * can therefore keep the first person's date instead of the other's.
 */
import { instantKey, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

const MOVED_BY = sql.raw(`('merged', 'unmerged')`);

/** Whether one end of a membership row, by its alias, only carries somebody on. */
export const carriedSql = {
  entered: (alias: string): SQL => {
    const reason = sql.raw(`${alias}.entered_reason`);
    return sql`(coalesce(${reason}->>'by', '') in ${MOVED_BY} or coalesce(${reason} ? 'since', false))`;
  },
  left: (alias: string): SQL => {
    const reason = sql.raw(`${alias}.left_reason`);
    return sql`(coalesce(${reason}->>'by', '') in ${MOVED_BY} or coalesce(${reason} ? 'moved', false))`;
  },
};

/** When the person in a membership row entered, whichever member they were then. */
export const enteredSinceSql = (alias: string): SQL =>
  sql.raw(`coalesce((${alias}.entered_reason->>'since')::timestamptz, ${alias}.entered_at)`);

export interface CarriedMoves {
  /** Member to the marks for the row that an evaluation opens for it now. */
  entering: Record<string, { since: string; from: string }>;
  /** Those of them that an undone merge made, so an undo is what moved them. */
  undone: string[];
  /** Members whose open row goes with the accounts that were taken from them. */
  leaving: string[];
  pending: { id: string; holder: string; dirty: boolean }[];
}
const NONE: CarriedMoves = { entering: {}, undone: [], leaving: [], pending: [] };
export const carriedIn = (
  carried: ReadonlyMap<string, CarriedMoves>,
  segmentId: string,
): CarriedMoves => carried.get(segmentId) ?? NONE;

/** What moved the accounts behind one transition, when that is all it was. */
export function carriedBy(
  moves: CarriedMoves,
  { direction, member_id }: { direction: 'entered' | 'left'; member_id: string },
): 'merged' | 'unmerged' | undefined {
  if (direction === 'left') return moves.leaving.includes(member_id) ? 'unmerged' : undefined;
  if (!(member_id in moves.entering)) return undefined;
  return moves.undone.includes(member_id) ? 'unmerged' : 'merged';
}

/**
 * The accounts have moved. Find each returning person's last stay, even
 * across several changes of member id. A real departure breaks it. If they
 * came back, the open row supplies the later date when we read the mark.
 */
export async function splitMemberships(tx: TenantTx, source: ReadonlyMap<string, string>) {
  await tx.execute(sql`
    with stays as materialized (
      select distinct on (i.member_id, p.segment_id)
        i.member_id as holder, i.id as account, split.survivor, p.id, p.segment_id, p.left_at
      from unnest(${sql.param([...source.keys()])}::uuid[], ${sql.param([...source.values()])}::uuid[])
        as split(holder, survivor)
      join identities i on i.member_id = split.holder
      join members t on t.anchor_identity_id = i.id and t.status = 'tombstone'
      join segment_memberships p on p.member_id = t.id and p.left_reason->>'by' = 'merged'
      left join members origin on origin.id = (p.entered_reason->>'from')::uuid
      join segments g on g.id = p.segment_id and g.deleted_at is null
      where p.entered_reason->>'from' is null or origin.anchor_identity_id = i.id
      order by i.member_id, p.segment_id, p.left_at desc, p.id
    ), moves as (
      select s.id, s.holder, q.id as open_id, s.survivor,
        origin.anchor_identity_id = s.account as borrowed
      from stays s
      left join segment_memberships q on q.member_id = s.survivor
        and q.segment_id = s.segment_id and q.left_at is null
      left join members origin on origin.id = (q.entered_reason->>'from')::uuid
      where q.id is not null or not exists (
        select from segment_memberships prior where prior.member_id = s.survivor
          and prior.segment_id = s.segment_id and prior.left_at >= s.left_at
          and not ${carriedSql.left('prior')})
    )
    update segment_memberships p set pending_for = m.holder
    from (select id, holder from moves union all
          select open_id, survivor from moves where borrowed) m
    where p.id = m.id
  `);
}

/** One pending-index lookup for the members and filters actually evaluated. */
export async function carriedMoves(
  tx: TenantTx,
  memberIds: readonly string[],
  segments: readonly string[],
): Promise<Map<string, CarriedMoves>> {
  const out = new Map<string, CarriedMoves>();
  if (!memberIds.length || !segments.length) return out;
  const { rows } = await tx.execute<{
    id: string;
    segment_id: string;
    holder: string;
    since: string;
    source: string;
    leaving: boolean;
    undone: boolean;
    dirty: boolean;
  }>(sql`
    select p.id, p.segment_id, p.pending_for as holder, p.left_at is null as leaving,
      ${instantKey(sql`coalesce(back.entered_at, ${enteredSinceSql('p')})`)} as since,
      coalesce(p.entered_reason->>'from',p.member_id::text) as source,
      h.created_at >= p.left_at as undone, h.derived_dirty_at is not null as dirty
    from segment_memberships p
    join lateral (select created_at, derived_dirty_at from members where id = p.pending_for offset 0) h on true
    left join lateral (
      select q.entered_at from segment_memberships q
      where h.created_at >= p.left_at and q.segment_id = p.segment_id
        and q.member_id = (p.left_reason->>'into')::uuid and q.left_at is null
        and q.entered_at > p.left_at and not ${carriedSql.entered('q')}
        and exists (select from segment_memberships prior
          where prior.member_id = q.member_id and prior.segment_id = q.segment_id
            and prior.left_at >= p.left_at and not ${carriedSql.left('prior')})
      limit 1
    ) back on true
    where p.pending_for is not null and p.pending_for = any(${sql.param(memberIds)}::uuid[])
      and p.segment_id = any(${sql.param(segments)}::uuid[])
    order by p.left_at, p.id for update of p
  `);
  for (const row of rows) {
    const moves: CarriedMoves = out.get(row.segment_id) ?? {
      entering: {},
      undone: [],
      leaving: [],
      pending: [],
    };
    moves.pending.push(row);
    if (row.leaving) moves.leaving.push(row.holder);
    else {
      moves.entering[row.holder] = { since: row.since, from: row.source };
      if (row.undone) moves.undone.push(row.holder);
    }
    out.set(row.segment_id, moves);
  }
  return out;
}

/** Rebuilds evaluate before clearing derived_dirty_at. Other misses on a
 * dirty profile leave the mark for the rebuild. */
export async function finishMoves(
  tx: TenantTx,
  moves: CarriedMoves,
  evaluated: readonly string[],
  changed: readonly { member_id: string }[],
  rebuilt = false,
) {
  if (!moves.pending.length) return;
  const scope = new Set(evaluated);
  const used = new Set(changed.map((r) => r.member_id));
  const ids = moves.pending
    .filter((r) => scope.has(r.holder) && (rebuilt || !r.dirty || used.has(r.holder)))
    .map((r) => r.id);
  if (ids.length)
    await tx.execute(sql`update segment_memberships set pending_for = null
    where id = any(${sql.param(ids)}::uuid[])`);
}
