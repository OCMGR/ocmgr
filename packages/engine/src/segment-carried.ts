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
 */
import { instantKey, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';

const { identities, members, segmentMemberships } = schema;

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
}
const NONE: CarriedMoves = { entering: {}, undone: [], leaving: [] };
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
 * For members about to be evaluated: where an entry would continue a membership
 * that a merge closed, and where a departure would only end what a merge
 * brought. A profile is rebuilt, and its filters asked again, up to some time
 * after the accounts moved, so a day is allowed for it.
 */
export async function carriedMoves(
  tx: TenantTx,
  memberIds: readonly string[],
  now: Date,
): Promise<Map<string, CarriedMoves>> {
  const out = new Map<string, CarriedMoves>();
  for (const ids of chunk([...new Set(memberIds)])) {
    const list = sql`${sql.param(ids)}::uuid[]`;
    const { rows } = await tx.execute<{
      segment_id: string;
      member_id: string;
      since: string | null;
      source: string;
      undone: boolean;
    }>(sql`
      with retired as materialized (
        -- A member that a merge ended, and who holds its account now.
        select t.id, t.merged_into, i.member_id as holder
        from ${identities} i join ${members} t on t.anchor_identity_id = i.id
        where i.member_id = any(${list}) and t.status = 'tombstone'
        union
        select t.id, t.merged_into, i.member_id
        from ${members} t join ${identities} i on i.id = t.anchor_identity_id
        where t.merged_into = any(${list}) and t.status = 'tombstone'
      ), closed as materialized (
        select distinct on (p.segment_id, r.holder) p.segment_id, r.id, r.holder, p.left_at,
          ${enteredSinceSql('p')} as since,
          -- The holder of an undone merge is newer than the merge.
          h.created_at > p.left_at as undone, h.created_at as split_at,
          coalesce(further.merged_into, r.merged_into) as survivor
        from retired r
        join ${segmentMemberships} p on p.member_id = r.id
          and p.left_at is not null and p.left_reason->>'by' = 'merged'
        join ${members} h on h.id = r.holder
        left join ${members} further on further.id = r.merged_into
        where r.holder = any(${list})
        order by p.segment_id, r.holder, p.left_at desc, p.id
      )
      select c.segment_id, c.holder as member_id, c.id as source,
        ${instantKey(sql`case when c.undone and kept.since > c.left_at then kept.since else c.since end`)} as since,
        c.undone
      from closed c
      left join lateral (
        select ${enteredSinceSql('q')} as since, q.left_at is null or ${carriedSql.left('q')} as stayed
        from ${segmentMemberships} q
        where c.undone and q.segment_id = c.segment_id and q.member_id = c.survivor
        order by q.entered_at desc limit 1
      ) kept on true
      where ${now}::timestamptz <= case when c.undone then c.split_at else c.left_at end + interval '1 day'
        and kept.stayed is not false
        -- In it already at the merge, or entered since: this is another time.
        and not exists (select 1 from ${segmentMemberships} again
          where again.segment_id = c.segment_id and again.member_id = c.holder
            and (c.undone or again.left_at is null or again.left_at >= c.left_at))
      union all
      select q.segment_id, q.member_id, r.id, null, true
      from retired r
      join ${segmentMemberships} q on q.member_id = r.merged_into and q.left_at is null
        and q.entered_reason->>'from' = r.id::text and q.entered_reason ? 'since'
      join ${members} h on h.id = r.holder
      where q.member_id = any(${list}) and r.holder <> q.member_id
        and ${now}::timestamptz <= h.created_at + interval '1 day'
    `);
    for (const row of rows) {
      const moves = out.get(row.segment_id) ?? { entering: {}, undone: [], leaving: [] };
      if (row.since === null) moves.leaving.push(row.member_id);
      else {
        moves.entering[row.member_id] = { since: row.since, from: row.source };
        if (row.undone) moves.undone.push(row.member_id);
      }
      out.set(row.segment_id, moves);
    }
  }
  return out;
}
