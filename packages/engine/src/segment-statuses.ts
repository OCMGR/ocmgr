import { parseSegmentFilter } from '@ocmgr/core';
import {
  dropFollowUps,
  FOLLOW_UP_KINDS,
  type FollowUp,
  type FollowUpKind,
  type FollowUpPart,
  type FollowUpPlace,
  type MergedSegmentChange,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { segmentPredicate } from './segment-filter.js';
import type { MembershipMove } from './segment-transition-details.js';

/** A status and a snooze to put on a new membership. */
export interface FollowUpValues {
  status: string | null;
  set_by_type: string | null;
  set_by_id: string | null;
  snoozed_until: string | null;
  follow_up: FollowUp;
}

/**
 * Per segment, map a member to the follow-up that it gets when the filter
 * matches it: the membership closed by this merge, by id, or what an undone
 * merge gives back.
 */
export type MergeFollowUps = ReadonlyMap<string, ReadonlyMap<string, string | FollowUpValues>>;

export function mergeFollowUps(
  changes: readonly MergedSegmentChange[],
  merges: readonly { survivor: string; loser: string }[] = [],
): MergeFollowUps {
  const result = new Map<string, Map<string, string>>();
  // Several links in a single pass can absorb an intermediate survivor.
  const final = new Map<string, string>();
  if (!changes.some((change) => change.followUpFor)) return result;
  for (const { survivor, loser } of [...merges].reverse())
    final.set(loser, final.get(survivor) ?? survivor);
  for (const { segmentId, membershipId, followUpFor } of changes) {
    if (!followUpFor) continue;
    const target = final.get(followUpFor) ?? followUpFor;
    const transfers = result.get(segmentId) ?? new Map<string, string>();
    if (!transfers.has(target)) transfers.set(target, membershipId);
    result.set(segmentId, transfers);
  }
  return result;
}

/** Both sets, the first one first: one undo can take members apart and join others. */
export function joinFollowUps(first: MergeFollowUps, second: MergeFollowUps): MergeFollowUps {
  if (!first.size) return second;
  const result = new Map(first);
  for (const [segmentId, transfers] of second)
    result.set(segmentId, new Map([...transfers, ...(first.get(segmentId) ?? [])]));
  return result;
}

interface FollowUpRow extends FollowUpValues {
  place: FollowUpPlace['place'];
  id: string | null;
  segment_id: string;
  member_id: string;
  /** Not a closed membership: what it has goes where its person goes. */
  open: boolean;
  waits_behind: string | null;
}
const FOLLOW_UP_ROW = sql`'membership' as place, sm.id, sm.segment_id, sm.member_id, sm.left_at is null as open,
  sm.status, sm.set_by_type::text as set_by_type, sm.set_by_id, to_jsonb(sm.snoozed_until) as snoozed_until,
  sm.follow_up, sm.waits_behind`;

/** The members that these accounts are on now. */
async function homesOf(
  tx: TenantTx,
  accounts: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const ids = [...new Set(accounts.filter((id) => id != null))];
  if (ids.length === 0) return new Map();
  const { rows } = await tx.execute<{ id: string; member_id: string }>(
    sql`select id, member_id from identities where id = any(${sql.param(ids)}::uuid[])`,
  );
  return new Map(rows.map((r) => [r.id, r.member_id]));
}

const accountsOf = (rows: readonly { follow_up: FollowUp | null }[]) =>
  rows.flatMap((r) => FOLLOW_UP_KINDS.map((kind) => r.follow_up?.[kind]?.account));

/** What a copy says about itself: the same as the original, but that it shows. */
const shown = ({ waits: _, ...part }: FollowUpPart): FollowUpPart => part;

/** Put each status and snooze that `follow_up` names on an open membership. */
async function writeFollowUps(
  tx: TenantTx,
  writes: readonly (FollowUpValues & { target: string })[],
): Promise<void> {
  if (writes.length === 0) return;
  await tx.execute(sql`
    update segment_memberships dst set
      status = case when w.follow_up ? 'status' then w.status else dst.status end,
      set_by_type = case when w.follow_up ? 'status' then w.set_by_type else dst.set_by_type end,
      set_by_id = case when w.follow_up ? 'status' then w.set_by_id else dst.set_by_id end,
      snoozed_until = case when w.follow_up ? 'snooze' then w.snoozed_until else dst.snoozed_until end,
      follow_up = coalesce(dst.follow_up, '{}'::jsonb) || w.follow_up
    from jsonb_to_recordset(${JSON.stringify(writes)}::jsonb) as w(target uuid, status text,
      set_by_type actor_type, set_by_id text, snoozed_until timestamptz, follow_up jsonb)
    where dst.id = w.target and dst.left_at is null and dst.kind = 'filter'`);
}

/** Only a new match in the merge's own evaluation can inherit follow-up.
 * Existing memberships win, and later re-entry starts fresh. Re-evaluate
 * automatic choices from the combined profile even when carrying a snooze.
 * The closed membership keeps its own, and waits for its person to come apart
 * from the member that shows it now. */
export async function carryFilterFollowUp(
  tx: TenantTx,
  transfers: ReadonlyMap<string, string | FollowUpValues>,
  rows: readonly MembershipMove[],
) {
  const pairs = rows.flatMap((row) => {
    const source = transfers.get(row.member_id);
    return source && row.direction === 'entered'
      ? [{ source, target: row.id, member: row.member_id }]
      : [];
  });
  const closed = pairs.flatMap((p) => (typeof p.source === 'string' ? [p.source] : []));
  const sources = new Map<string, FollowUpRow>();
  if (closed.length)
    for (const row of (
      await tx.execute<FollowUpRow & Record<string, unknown>>(sql`
        select ${FOLLOW_UP_ROW} from segment_memberships sm
        where sm.id = any(${sql.param(closed)}::uuid[]) and sm.follow_up is not null
          and sm.left_reason ->> 'by' = 'merged'`)
    ).rows)
      sources.set(row.id as string, row);
  const homes = await homesOf(tx, accountsOf([...sources.values()]));
  const writes: (FollowUpValues & { target: string })[] = [];
  const behind: { id: string; member: string }[] = [];
  for (const { source, target, member } of pairs) {
    if (typeof source !== 'string') {
      writes.push({ ...source, target });
      continue;
    }
    const row = sources.get(source);
    if (row === undefined) continue;
    // One undo can join members and take others apart: only for who is here.
    const follow_up: FollowUp = {};
    for (const kind of FOLLOW_UP_KINDS) {
      const part = row.follow_up[kind];
      if (part && homes.get(part.account) === member) follow_up[kind] = shown(part);
    }
    if (Object.keys(follow_up).length === 0) continue;
    writes.push({ ...values(row), follow_up, target });
    behind.push({ id: source, member });
  }
  await writeFollowUps(tx, writes);
  if (behind.length)
    await tx.execute(sql`
      update segment_memberships sm set waits_behind = m.anchor_identity_id
      from jsonb_to_recordset(${JSON.stringify(behind)}::jsonb) as b(id uuid, member uuid)
      join members m on m.id = b.member
      where sm.id = b.id`);
}

const values = (row: FollowUpRow) => ({
  status: row.status,
  set_by_type: row.set_by_type,
  set_by_id: row.set_by_id,
  snoozed_until: row.snoozed_until,
});

/**
 * After an undone merge, give each person who came apart the status and the
 * snooze that are theirs. A copy goes from the member that they are no longer
 * on; one that somebody changed there is not a copy any more. Returns them for
 * the evaluation that follows: the person gets them when the filter matches
 * them again.
 *
 * A member shows the follow-up of one person. The one that the member stands
 * for comes first; the others wait until they part from that person too. A
 * member that leaves the segment and comes back starts fresh: only coming apart
 * counts.
 */
export async function returnFollowUps(
  tx: TenantTx,
  memberIds: readonly string[],
): Promise<MergeFollowUps> {
  const result = new Map<string, Map<string, FollowUpValues>>();
  if (!memberIds.length) return result;
  const ids = sql`${sql.param([...memberIds])}::uuid[]`;
  const { rows } = await tx.execute<FollowUpRow & Record<string, unknown>>(sql`
    with here as (select id::text from identities where member_id = any(${ids}))
    select ${FOLLOW_UP_ROW} from segment_memberships sm
    where sm.follow_up is not null and (
      (sm.left_at is null and sm.member_id = any(${ids}))
      or (sm.waits_behind is not null and (
        sm.follow_up -> 'status' ->> 'account' in (select id from here)
        or sm.follow_up -> 'snooze' ->> 'account' in (select id from here))))
    union all
    select 'explicit', null, segment_id, member_id, true, status, set_by_type::text, set_by_id,
      to_jsonb(snoozed_until), follow_up, null
    from segment_members where follow_up is not null and member_id = any(${ids})
    union all
    select 'waiting', id, segment_id, member_id, true, label ->> 'status', label ->> 'set_by_type',
      label ->> 'set_by_id', label -> 'snoozed_until', label -> 'follow_up', null
    from label_duplicates where segment_id is not null and member_id = any(${ids})
      and jsonb_typeof(label -> 'follow_up') = 'object'
    order by 1, 2, 3, 4`);
  if (rows.length === 0) return result;
  const homes = await homesOf(tx, [...accountsOf(rows), ...rows.map((r) => r.waits_behind)]);
  const here = new Set(memberIds);

  interface Theirs {
    row: FollowUpRow;
    kind: FollowUpKind;
    part: FollowUpPart;
    home: string;
  }
  const places = new Map<string, Theirs[]>();
  const away: Parameters<typeof dropFollowUps>[1][number][] = [];
  for (const row of rows) {
    const gone = { status: false, snooze: false };
    for (const kind of FOLLOW_UP_KINDS) {
      const part = row.follow_up[kind];
      const home = part && homes.get(part.account);
      if (!part || !home || !here.has(home)) continue;
      if (row.open) {
        if (home === row.member_id) continue;
        gone[kind] = true;
      } else if (!part.waits || home === homes.get(row.waits_behind ?? '')) continue;
      const place = `${row.segment_id}|${home}`;
      places.set(place, [...(places.get(place) ?? []), { row, kind, part, home }]);
    }
    if (gone.status || gone.snooze)
      away.push({
        ...gone,
        ...(row.place === 'explicit'
          ? { place: row.place, segment: row.segment_id, member: row.member_id }
          : { place: row.place, id: row.id as string }),
      });
  }
  if (places.size === 0) return result;
  await dropFollowUps(tx, away);

  const holders = [...new Set([...places.values()].flatMap((p) => p.map((t) => t.home)))];
  const { rows: held } = await tx.execute<{
    member_id: string;
    anchor: string | null;
    open:
      | {
          id: string;
          segment: string;
          filter: boolean;
          /** Nobody chose a status, or a snooze, here. */
          empty: Record<FollowUpKind, boolean>;
          follow_up: FollowUp | null;
        }[]
      | null;
  }>(sql`
    select m.id as member_id, m.anchor_identity_id as anchor, (
      select jsonb_agg(jsonb_build_object('id', sm.id, 'segment', sm.segment_id,
        'filter', sm.kind = 'filter', 'follow_up', sm.follow_up, 'empty', jsonb_build_object(
          'status', sm.set_by_type is not distinct from 'system'
            or (sm.status is null and sm.set_by_type is null),
          'snooze', sm.snoozed_until is null)))
      from segment_memberships sm where sm.member_id = m.id and sm.left_at is null
        and sm.segment_id = any(${sql.param([...new Set(rows.map((r) => r.segment_id))])}::uuid[])) as open
    from members m where m.id = any(${sql.param(holders)}::uuid[])`);
  const members = new Map(held.map((m) => [m.member_id, m]));

  /** The closed memberships by segment and by who they are about. */
  const closed = new Map<string, Set<FollowUpRow>>();
  for (const row of rows)
    for (const kind of row.open ? [] : FOLLOW_UP_KINDS) {
      const account = row.follow_up[kind]?.account;
      if (account === undefined) continue;
      const about = `${row.segment_id}|${account}`;
      closed.set(about, (closed.get(about) ?? new Set()).add(row));
    }

  const writes: (FollowUpValues & { target: string })[] = [];
  const changed = new Set<FollowUpRow>();
  const change = (row: FollowUpRow, to: Partial<FollowUpRow>) => {
    changed.add(Object.assign(row, to));
  };
  const written = (t: Theirs) => Date.parse(t.part.at);
  for (const theirs of places.values()) {
    const { home, row: first } = theirs[0] as Theirs;
    const holder = members.get(home);
    const open = holder?.open?.find((o) => o.segment === first.segment_id);
    // The latest first, and what a member showed before what waited.
    theirs.sort((a, b) => written(b) - written(a) || Number(b.row.open) - Number(a.row.open));
    const best = theirs.find((t) => t.part.account === holder?.anchor) ?? (theirs[0] as Theirs);
    const { account } = best.part;
    // Also when they show one half of it already: the other half can have waited
    // for somebody else to leave. One that says nothing is their own.
    const free =
      open === undefined ||
      (open.filter &&
        account === holder?.anchor &&
        FOLLOW_UP_KINDS.every(
          (k) => open.empty[k] || (open.follow_up?.[k]?.account ?? account) === account,
        ));
    const empty = (kind: FollowUpKind) => open === undefined || open.empty[kind];
    if (free) {
      const got: FollowUpValues = {
        status: null,
        set_by_type: null,
        set_by_id: null,
        snoozed_until: null,
        follow_up: {},
      };
      for (const { row, kind, part } of theirs) {
        if (part.account !== account || got.follow_up[kind] || !empty(kind)) continue;
        got.follow_up[kind] = shown(part);
        const { snoozed_until, ...status } = values(row);
        Object.assign(got, kind === 'snooze' ? { snoozed_until } : status);
      }
      // The member showed the other half with it, of somebody who is still here.
      for (const { row, kind, part } of theirs) {
        if (row !== best.row || got.follow_up[kind] || !empty(kind)) continue;
        got.follow_up[kind] = shown(part);
        const { snoozed_until, ...status } = values(row);
        Object.assign(got, kind === 'snooze' ? { snoozed_until } : status);
      }
      if (open) writes.push({ ...got, target: open.id });
      else {
        const transfers = result.get(first.segment_id) ?? new Map<string, FollowUpValues>();
        result.set(first.segment_id, transfers.set(home, got));
      }
      // They have it: no status of theirs waits in this segment any more, or no
      // snooze. The other one can still wait, for the next person to come apart.
      const given = FOLLOW_UP_KINDS.filter(
        (kind) => !empty(kind) || got.follow_up[kind]?.account === account,
      );
      for (const row of closed.get(`${first.segment_id}|${account}`) ?? []) {
        const follow_up = { ...row.follow_up };
        for (const kind of given)
          if (follow_up[kind]?.account === account)
            follow_up[kind] = shown(follow_up[kind] as FollowUpPart);
        const waits = FOLLOW_UP_KINDS.some((kind) => follow_up[kind]?.waits);
        change(row, { follow_up, ...(waits ? {} : { waits_behind: null }) });
      }
    }
    for (const { row, part } of theirs)
      if (!row.open && row.waits_behind !== null && !(free && part.account === account))
        change(row, { waits_behind: free ? account : (holder?.anchor ?? row.waits_behind) });
  }
  await writeFollowUps(tx, writes);
  if (changed.size)
    await tx.execute(sql`
      update segment_memberships sm set follow_up = c.follow_up, waits_behind = c.waits_behind
      from jsonb_to_recordset(${JSON.stringify([...changed].map(({ id, follow_up, waits_behind }) => ({ id, follow_up, waits_behind })))}::jsonb)
        as c(id uuid, follow_up jsonb, waits_behind uuid)
      where sm.id = c.id`);
  return result;
}

/** The first matching vocabulary entry wins, using the member compiler once. */
export async function compileAutomaticStatuses(
  tx: TenantTx,
  statuses: readonly { key: string; filter?: unknown }[],
): Promise<SQL | null> {
  const branches: SQL[] = [];
  for (const status of statuses) {
    if (status.filter === undefined) continue;
    const predicate = await segmentPredicate(
      tx,
      { filter: parseSegmentFilter(status.filter) },
      undefined,
      { fewMembers: true },
    );
    branches.push(sql`when ${predicate ?? sql`false`} then ${status.key}`);
  }
  return branches.length ? sql`case ${sql.join(branches, sql` `)} else null::text end` : null;
}

/** Same bounded scope after every membership diff, explicit and filter members. */
export async function applyAutomaticStatuses(
  tx: TenantTx,
  segmentId: string,
  scope: SQL,
  automatic: SQL | null,
  groupId?: string,
): Promise<void> {
  if (!automatic) return;
  const changed = (
    await tx.execute<{ member_id: string; before: string | null; status: string }>(sql`
    with candidates as materialized (
      select m.id as member_id, em.member_id is not null as explicit,
        case when em.member_id is not null then em.status else sm.status end as before,
        case when em.member_id is not null then em.set_by_type else sm.set_by_type end as owner,
        ${automatic} as status
      from (${scope}) scope
      join members m on m.id = scope.member_id and m.status = 'active'
      join segment_memberships sm on sm.member_id = m.id and sm.segment_id = ${segmentId}::uuid and sm.left_at is null
      left join segment_members em on em.member_id = m.id and em.segment_id = sm.segment_id
      -- Called only from the membership diff, with at most REFRESH_CHUNK ids.
      left join lateral (
        select p.* from member_profiles p
        where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0
      ) p on true
    ), changed as materialized (
      select * from candidates where status is not null and status is distinct from before
        and (before is null or owner is null or owner not in ('user', 'operator', 'api'))
    ), explicit_updates as (
      update segment_members em set status = c.status, set_by_type = 'system', set_by_id = null
      from changed c where c.explicit and em.segment_id = ${segmentId}::uuid and em.member_id = c.member_id
    ), filter_updates as (
      -- What a membership by hand took over from the filter's is replaced there too.
      update segment_memberships sm set status = case when c.explicit then null else c.status end,
        set_by_type = case when c.explicit then null else 'system'::actor_type end, set_by_id = null
      from changed c where (not c.explicit or sm.status is not null or sm.set_by_type is not null) and sm.segment_id = ${segmentId}::uuid and sm.member_id = c.member_id and sm.left_at is null
    ) select member_id, before, status from changed
  `)
  ).rows;
  if (changed.length)
    await tx.insert(schema.auditEvents).values(
      changed.map((row) => ({
        action: 'segment.member_status_changed',
        groupId: groupId ?? null,
        actorType: 'system' as const,
        subjects: { segmentId, memberId: row.member_id },
        before: { status: row.before },
        after: { status: row.status, reason: 'filter', setByType: 'system' },
        // The time of this write, as for a status that a person sets. The transaction
        // can be older than the merge that it waited for, or that it is part of, and
        // an undone merge asks which of the two came first.
        createdAt: sql`clock_timestamp()`,
      })),
    );
}
