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
  undone: Set<string>;
  /** Members whose open row goes with the accounts that were taken from them. */
  leaving: Set<string>;
  pending: { id: string; holder: string; dirty: boolean }[];
}
const NONE: CarriedMoves = { entering: {}, undone: new Set(), leaving: new Set(), pending: [] };
export const carriedIn = (
  carried: ReadonlyMap<string, CarriedMoves>,
  segmentId: string,
): CarriedMoves => carried.get(segmentId) ?? NONE;

/** What moved the accounts behind one transition, when that is all it was. */
export function carriedBy(
  moves: CarriedMoves,
  { direction, member_id }: { direction: 'entered' | 'left'; member_id: string },
): 'merged' | 'unmerged' | undefined {
  if (direction === 'left') return moves.leaving.has(member_id) ? 'unmerged' : undefined;
  if (!(member_id in moves.entering)) return undefined;
  return moves.undone.has(member_id) ? 'unmerged' : 'merged';
}

/**
 * The accounts have moved. Find each returning person's last stay, even
 * across several changes of member id. Take the latest close per account.
 * A hand-set stay follows its returned label. An unversioned filter close
 * cannot establish continuity. Check intervening holders at evaluation.
 */
export async function splitMemberships(tx: TenantTx, source: ReadonlyMap<string, string>) {
  await tx.execute(sql`
    with stays as materialized (
      select distinct on (i.id, p.segment_id)
        i.member_id as holder, i.id as account, split.survivor, p.id, p.segment_id, p.left_at,
        (p.left_reason->>'into')::uuid as destination,
        p.left_reason->>'definition_version' = g.definition_version::text
          or (p.kind <> 'filter' and exists (select from segment_members em
            where em.member_id = i.member_id and em.segment_id = p.segment_id
              and em.origin_identity_id = i.id)) as eligible
      from unnest(${sql.param([...source.keys()])}::uuid[], ${sql.param([...source.values()])}::uuid[])
        as split(holder, survivor)
      join identities i on i.member_id = split.holder
      join members t on t.anchor_identity_id = i.id and t.status = 'tombstone'
      join lateral (
        -- Keep the cast below OFFSET 0 so RLS can use the members key.
        select id, segment_id, kind, (entered_reason->>'from')::uuid as origin_id, left_reason, left_at
        from segment_memberships
        where member_id = t.id and left_reason->>'by' = 'merged' offset 0
      ) p on true
      left join members origin on origin.id = p.origin_id
      join segments g on g.id = p.segment_id and g.deleted_at is null
      where p.origin_id is null or origin.anchor_identity_id = i.id
      order by i.id, p.segment_id, p.left_at desc, p.id
    ), moves as (
      select s.id, s.holder, q.id as open_id, s.survivor,
        -- An earlier undo can take the original contributor away. The
        -- same open stay also covers a second account merged into it.
        origin.anchor_identity_id = s.account or
          (s.destination = s.survivor and q.entered_at <= s.left_at
            and original.member_id <> s.survivor) as borrowed
      from stays s
      left join lateral (
        select id, entered_at, (entered_reason->>'from')::uuid as origin_id
        from segment_memberships where member_id = s.survivor
          and segment_id = s.segment_id and left_at is null offset 0
      ) q on true
      left join members origin on origin.id = q.origin_id
      left join identities original on original.id = origin.anchor_identity_id
      where s.eligible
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
    since: string | null;
    continuous: boolean;
    source: string;
    leaving: boolean;
    undone: boolean;
    dirty: boolean;
  }>(sql`
    with recursive pending as materialized (
      select p.id, p.segment_id, p.pending_for as holder, p.left_at,
        (p.left_reason->>'into')::uuid as destination,
        ${enteredSinceSql('p')} as since,
        coalesce(p.entered_reason->>'from',p.member_id::text) as source,
        coalesce((p.entered_reason->>'from')::uuid,p.member_id) as source_id,
        -- An older worker can leave an unversioned incoming filter mark.
        -- Keep it in the locked set for cleanup, never as proof of a stay.
        -- While old and new workers run together in an upgrade, an old one can
        -- also leave a mark that it should have used. The next evaluation by a
        -- new worker, within the hour, clears that.
        (p.left_reason ? 'definition_version' or (p.kind <> 'filter' and exists (
          select from segment_members em where em.member_id = p.pending_for
            and em.segment_id = p.segment_id))) as eligible,
        h.derived_dirty_at is not null as dirty
      from segment_memberships p
      join lateral (select derived_dirty_at from members where id = p.pending_for offset 0) h on true
      where p.pending_for is not null and p.pending_for = any(${sql.param(memberIds)}::uuid[])
        and p.segment_id = any(${sql.param(segments)}::uuid[])
      order by p.left_at, p.id for update of p
    ), returning_accounts as materialized (
      select p.*, m.anchor_identity_id::text as account
      from pending p
      join lateral (select anchor_identity_id from members where id = p.source_id offset 0) m on true
      -- A later merge can forward a return to a much older holder.
      where p.eligible and p.destination <> p.holder
    ), changes as materialized (
      -- A redirect is permanent, even if the account left before the
      -- merge. Only splits and repairs can divert it. Read those once
      -- per batch, never the workspace's member.merged audit history.
      select created_at, subjects from audit_events
      where exists (select from returning_accounts)
        and action in ('member.split','identity.split','cache.rebuilt')
        and created_at between (select min(left_at) from returning_accounts) and statement_timestamp()
    ), legacy as materialized (
      -- A split without account groups could have diverted the account
      -- before a later merge. A repair names only who was repointed.
      select created_at, subjects from changes
      where jsonb_typeof(subjects->'moves') is distinct from 'array'
    ), divisions as materialized (
      -- Give each exit a disjoint arrival range. The recursive join can
      -- hash by account and holder instead of sorting all exits per step.
      select *, lag(at) over (partition by previous, account order by at) as prior,
        count(*) over (partition by previous, account, at) as exits
      from (
        select coalesce(move->>'from', a.subjects->>'from') as previous,
          move->>'to' as next_holder, a.created_at as at, account
        from changes a
        cross join lateral jsonb_array_elements(case when jsonb_typeof(a.subjects->'moves') = 'array'
          then a.subjects->'moves' end) move
        cross join lateral jsonb_array_elements_text(case when jsonb_typeof(move->'identities') = 'array'
          then move->'identities' end) i(account)
        where account in (select account from returning_accounts)
      ) relevant
    ), walk as (
      select id, account, holder, segment_id, destination as member,
        left_at as arrived, true as dated, 0 as depth, false as undone,
        null::timestamptz as departed, null::timestamptz as returned
      from returning_accounts
      union all
      select w.id, w.account, w.holder, w.segment_id,
        case when d.at is null then m.merged_into
          when pg_input_is_valid(d.next_holder, 'uuid') then d.next_holder::uuid end,
        coalesce(d.at, q.merged, w.arrived),
        d.at is not null or q.merged is not null, w.depth + 1, w.undone or d.at is not null,
        greatest(w.departed, q.departed, q.added), greatest(w.returned, q.returned)
      from walk w
      join lateral (select merged_into from members where id = w.member offset 0) m on true
      left join divisions d on d.previous = w.member::text and d.account = w.account
        and d.at >= w.arrived and (d.prior is null or d.prior < w.arrived)
      -- A merge while outside the segment has no closing time here.
      -- Keep the earlier bound for departures, but never infer a return
      -- on the next holder without knowing when the account got there.
      cross join lateral (
        select max(left_at) filter (where left_reason->>'by' = 'merged'
            and left_at <= statement_timestamp()) as merged,
          max(left_at) filter (where left_at <= coalesce(d.at, statement_timestamp())
            and not ${carriedSql.left('sm')}
            and coalesce(left_reason->>'by','') <> 'promoted-to-explicit') as departed,
          -- A hand add belongs to the holder. Only a later filter match
          -- can establish a new shared stay after a departure.
          max(entered_at) filter (where entered_at >= w.arrived
            and sm.change->>'cause' = 'explicit' and not ${carriedSql.entered('sm')}) as added,
          max(entered_at) filter (where w.dated and entered_at > w.arrived
            and sm.change->>'cause' is distinct from 'explicit' and not ${carriedSql.entered('sm')}) as returned
        from segment_memberships sm
        where sm.member_id = w.member and sm.segment_id = w.segment_id
          and (left_at is null or left_at >= w.arrived)
          and entered_at <= coalesce(d.at, statement_timestamp())
      ) q
      where w.member <> w.holder and w.depth < 64 and coalesce(d.exits, 1) = 1
        and not exists (select from legacy l
          where l.created_at between w.arrived and coalesce(d.at, statement_timestamp())
            and (l.subjects->>'from' = w.member::text or l.subjects->'repointed' ? w.account))
    )
    select p.id, p.segment_id, p.holder, p.left_at is null as leaving,
      ${instantKey(sql`coalesce(h.returned, p.since)`)} as since,
      p.source, p.dirty, coalesce(h.undone, false) as undone,
      p.eligible and p.destination is not null and
        (p.destination = p.holder or
          (h.id is not null and (h.departed is null or h.returned > h.departed))) as continuous
    from pending p
    left join walk h on h.id = p.id and h.member = h.holder
    order by p.left_at, p.id
  `);
  for (const row of rows) {
    const moves: CarriedMoves = out.get(row.segment_id) ?? {
      entering: {},
      undone: new Set(),
      leaving: new Set(),
      pending: [],
    };
    moves.pending.push(row);
    if (row.leaving) moves.leaving.add(row.holder);
    else if (row.continuous && row.since !== null) {
      moves.entering[row.holder] = { since: row.since, from: row.source };
      if (row.undone) moves.undone.add(row.holder);
      else moves.undone.delete(row.holder);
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
