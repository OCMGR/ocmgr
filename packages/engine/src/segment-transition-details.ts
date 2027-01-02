import { type SegmentChange, type SegmentDefinition, segmentFilterConditions } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { accountCountSql } from './carriers.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

export const keptByHand = { summary: 'kept by hand', cause: 'explicit' } as const;

/**
 * Only name causes established by the writer. A manual write can also trigger
 * other segments' filters (or re-enter its own); the hook name alone does not
 * establish a manual transition. Unknown causes use the UI fallback.
 */
export function membershipChange(
  by: string,
  direction: 'entered' | 'left',
  mutation: 'explicit' | 'filter' | 'merge',
  definition?: SegmentDefinition,
): SegmentChange | undefined {
  if (mutation === 'explicit' && by === 'promoted-to-explicit' && direction === 'left')
    return keptByHand;
  if (
    mutation === 'explicit' &&
    ['segment.added', 'segment.removed', 'explicit', 'removed', 'promoted-to-explicit'].includes(by)
  )
    return {
      summary: direction === 'entered' ? 'added by hand' : 'removed by hand',
      cause: 'explicit',
    };
  if (by === 'segment.updated') return { summary: 'filter changed', cause: 'filter_edit' };
  const filter = definition?.filter;
  if (
    filter &&
    'field' in filter &&
    ['contact.tags', 'contact.is_team', 'organisation.tags'].includes(filter.field) &&
    (by.startsWith('tag.') || by.startsWith('organisation.tag') || by === 'organisation.untagged')
  )
    return {
      summary:
        by.endsWith('removed') || by.endsWith('untagged') || by.endsWith('deleted')
          ? 'tag removed'
          : by.endsWith('renamed')
            ? 'tag renamed'
            : 'tag added',
      cause: 'tag',
      field: filter.field,
    };
  if (by === 'merged') return { summary: 'linked accounts', cause: 'link' };
  if (by === 'unmerged') return { summary: 'accounts unmerged', cause: 'unmerge' };
  // A single activity window has an unambiguous clock-driven departure. A
  // compound filter can fail for another condition, so do not guess its cause.
  if (
    direction === 'left' &&
    ['segment.refresh', 'segment.refresh.requested', 'refresh'].includes(by) &&
    filter &&
    'field' in filter &&
    filter.field === 'activity.last_at' &&
    filter.op === 'within_last' &&
    typeof filter.value === 'object' &&
    filter.value !== null &&
    'days' in filter.value &&
    typeof filter.value.days === 'number'
  )
    return {
      summary: `no activity in ${filter.value.days} days`,
      field: filter.field,
      cause: 'time',
    };
  if (mutation === 'filter')
    return {
      summary: direction === 'entered' ? 'matched the filter' : 'no longer matches the filter',
    };
  return undefined;
}

export interface MembershipMove {
  id: string;
  member_id: string;
  direction: 'entered' | 'left';
  /** Its accounts moved here or away: nobody joined, nobody left. */
  carried?: 'merged' | 'unmerged' | undefined;
}

/**
 * Stamp only rows returned by this mutation. The graph/segment lock is held by
 * every caller. One count and one window over the batch, never a count per row.
 * Ties are applied in member/id order, the reverse of history's keyset order.
 * No values are backfilled into old history or changed on a no-op evaluation.
 * The rows are newer than their statistics, so a planner expects one of them and
 * would join by comparing every pair: each row is looked up by its key instead.
 */
export async function recordMembershipDetails(
  tx: TenantTx,
  segmentId: string,
  moves: readonly MembershipMove[],
  by: string,
  mutation: 'explicit' | 'filter' | 'merge',
  definition?: SegmentDefinition,
  accounts?: AccountCountChange,
  moveRows?: SQL,
): Promise<void> {
  if (moves.length === 0 && moveRows === undefined) return;
  const settings = await getWorkspaceSettings(tx);
  const changes = new Map<string, SegmentChange>();
  for (const move of moves) {
    const change = move.carried && membershipChange(move.carried, move.direction, 'merge');
    if (change) changes.set(move.id, change);
  }
  if (accounts && definition?.filter) {
    const after = await captureAccountCounts(
      tx,
      moves.map((m) => m.member_id),
    );
    for (const move of moves) {
      if (move.carried) continue;
      const from = accounts.before.get(move.member_id);
      const to = after.get(move.member_id);
      if (from === undefined || to === undefined || from === to) continue;
      const condition = segmentFilterConditions(definition.filter).find(
        (c) =>
          c.field === 'contact.identity_count' &&
          numberMatches(from, c.op, c.value) !== numberMatches(to, c.op, c.value),
      );
      if (condition)
        changes.set(move.id, {
          summary:
            accounts.cause === 'link'
              ? 'linked accounts'
              : accounts.cause === 'split'
                ? 'split: account unlinked'
                : 'accounts unmerged',
          field: condition.field,
          from,
          to,
          cause: accounts.cause,
          ...(accounts.cause === 'unmerge' ? { note: 'unmerged in review' } : {}),
        });
    }
  }
  const enteredChange = membershipChange(by, 'entered', mutation, definition);
  const leftChange = membershipChange(by, 'left', mutation, definition);
  const endpoints = sql`
    with moved as materialized (
      select v.*, case when v.direction = 'entered' then sm.entered_at else sm.left_at end as at,
        case when ${isOutsideCommunitySetSql(settings, sql`v.member_id`)} then 0
        when direction = 'entered' then 1 else -1 end as delta
      from (${
        moveRows ??
        sql`select * from jsonb_to_recordset(${JSON.stringify(moves.map((m) => ({ ...m, detail: changes.get(m.id) ?? null })))}::jsonb)
        as x(id uuid, member_id uuid, direction text, detail jsonb)`
      }) v(id, member_id, direction, detail)
      cross join lateral (
        select r.entered_at, r.left_at from ${schema.segmentMemberships} r where r.id = v.id offset 0
      ) sm
    ), final_size as materialized (
      select count(*)::int as n from ${schema.segmentMemberships} sm
      where sm.segment_id = ${segmentId}::uuid and sm.left_at is null
        and not ${isOutsideCommunitySetSql(settings, sql`sm.member_id`)}
    ), sizes as (
      select id, direction, detail, (n - sum(delta) over () + sum(delta) over (
        order by at, member_id, direction, id rows unbounded preceding))::int as n
      from moved cross join final_size
    ), endpoints as (
      select id, jsonb_build_object(
        'entered', max(n) filter (where direction = 'entered'),
        'left', max(n) filter (where direction = 'left'),
        'enteredDetail', (jsonb_agg(detail) filter (where direction = 'entered'))->0,
        'leftDetail', (jsonb_agg(detail) filter (where direction = 'left'))->0) as s
      from sizes group by id
    )`;
  const stamp = (ids: string[]) => sql`
    update ${schema.segmentMemberships} sm set
      (change, size_after, left_change, left_size_after) = (select
        case when sm.size_after is null and s->'entered' <> 'null' then coalesce(nullif(s->'enteredDetail', 'null'), ${enteredChange ? JSON.stringify(enteredChange) : null}::jsonb) else sm.change end,
        coalesce(sm.size_after, (s->>'entered')::int),
        case when sm.left_size_after is null and s->'left' <> 'null' then coalesce(nullif(s->'leftDetail', 'null'), ${leftChange ? JSON.stringify(leftChange) : null}::jsonb) else sm.left_change end,
        coalesce(sm.left_size_after, (s->>'left')::int)
        from (select (select s from by_id)->(sm.id::text) as s offset 0) found)
    where sm.id = any(${sql.param(ids)}::uuid[])`;
  if (moveRows === undefined) {
    await tx.execute(sql`${endpoints},
      by_id as materialized (select jsonb_object_agg(id, s) as s from endpoints)
      ${stamp(moves.map((m) => m.id))}`);
    return;
  }

  // A cleared filter can cover the whole workspace. Keep one window over
  // all departures, but fetch only a page of the resulting sizes at a time.
  // Use the same bound as a full add_to_segment request, so a million
  // departures take 100 updates. The cursor sees the pre-stamp snapshot.
  // Rollback (including to a savepoint before DECLARE) closes it on error.
  const pageSize = 10_000;
  await tx.execute(sql`declare membership_sizes no scroll cursor for
    ${endpoints} select id, s from endpoints`);
  for (;;) {
    const { rows } = await tx.execute<{ id: string; s: unknown }>(
      sql`fetch forward ${sql.raw(String(pageSize))} from membership_sizes`,
    );
    if (!rows.length) break;
    const page = Object.fromEntries(rows.map(({ id, s }) => [id, s]));
    await tx.execute(sql`with by_id as materialized (select ${JSON.stringify(page)}::jsonb as s)
      ${stamp(Object.keys(page))}`);
    if (rows.length < pageSize) break;
  }
  await tx.execute(sql`close membership_sizes`);
}

export interface AccountCountChange {
  before: ReadonlyMap<string, number>;
  cause: 'link' | 'split' | 'unmerge';
}

export async function captureAccountCounts(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = (
    await tx.execute<{ member_id: string; n: number }>(sql`
    select member_id, ${accountCountSql()} as n from ${schema.identities} i
    where member_id in (${sql.join(
      [...new Set(ids)].map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) group by member_id
  `)
  ).rows;
  return new Map(rows.map((r) => [r.member_id, r.n]));
}

function numberMatches(n: number, op: string, value: unknown): boolean | undefined {
  if (op === 'between' && Array.isArray(value)) return n >= value[0] && n <= value[1];
  if (typeof value !== 'number') return undefined;
  switch (op) {
    case 'eq':
      return n === value;
    case 'ne':
      return n !== value;
    case 'gt':
      return n > value;
    case 'gte':
      return n >= value;
    case 'lt':
      return n < value;
    case 'lte':
      return n <= value;
    default:
      return undefined;
  }
}
