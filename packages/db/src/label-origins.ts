/**
 * Whose a label is, when members merge and come apart (ADR 0023).
 *
 * A tag, an explicit segment membership, a custom value and a note belong to
 * the member that they were written on. A merge moves them, so it writes on
 * each row the original account of the member that it came from
 * (`origin_identity_id`), and that member (`origin_member_id`). Null means the
 * member that the row is on. When both
 * members have the same label, one row shows and the other person's row waits in
 * `label_duplicates`, in the order in which the merges put them.
 *
 * So an undone merge needs no history: each row goes to the member that has its
 * account now, and each member shows the first of its rows. What somebody writes
 * while the accounts are together is about the member that keeps its id. Taking
 * a label off takes it off for everybody who is merged there. A new value for a
 * custom field replaces the value that showed, and an older one of the same
 * person.
 *
 * The two columns also tell an erasure where a row was written and which
 * members it has been on since, without the record of the moves
 * (`erasure-labels.ts`).
 */
import { type SQL, sql } from 'drizzle-orm';
import { identityWindows, SKEW_MS } from './erasure-subjects.js';
import { accountPaths, followUpOfExplicit } from './follow-ups.js';
import { auditEvents } from './schema/index.js';
import type { TenantTx } from './tenant.js';

/** One kind of label that a member has at most once for each key. */
const KINDS = [
  {
    kind: 'tags',
    table: 'member_tags',
    key: 'tag_id',
    primary: ['workspace_id', 'member_id', 'tag_id'],
    content: [
      'created_by_type',
      'created_by_id',
      'created_at',
      'origin_identity_id',
      'origin_member_id',
    ],
  },
  {
    kind: 'segments',
    table: 'segment_members',
    key: 'segment_id',
    primary: ['workspace_id', 'segment_id', 'member_id'],
    content: [
      'created_by_type',
      'created_by_id',
      'created_at',
      'status',
      'set_by_type',
      'set_by_id',
      'snoozed_until',
      'origin_identity_id',
      'origin_member_id',
      'follow_up',
    ],
  },
  {
    kind: 'customFields',
    table: 'member_custom_values',
    key: 'field_id',
    primary: ['workspace_id', 'member_id', 'field_id'],
    content: [
      'value',
      'is_array',
      'observed_at',
      'created_at',
      'updated_at',
      'origin_identity_id',
      'origin_member_id',
    ],
  },
] as const;
type KindOf = (typeof KINDS)[number];
const SEGMENTS = KINDS[1];
export type Kind = (typeof KINDS)[number]['kind'];

/**
 * `created_by_id` of an explicit membership that nobody made: a merge put it in
 * front of the other person's, to show the status that the member had in the
 * segment by its filter. It goes when no other membership is left beside it.
 */
export const MADE_BY_MERGE = 'merge';
const madeByMerge = (r: LabelRow) =>
  r.label.created_by_type === 'system' && r.label.created_by_id === MADE_BY_MERGE;

/** The original account of a member, for a row that a merge takes off it. */
export const originOf = (
  column: string,
  { from, origin }: { from: string; origin?: string | undefined },
): SQL =>
  origin === undefined
    ? sql`coalesce(${sql.raw(column)}, (select anchor_identity_id from members where id = ${from}::uuid))`
    : sql`coalesce(${sql.raw(column)}, ${origin}::uuid)`;

/** The member that a row was written on, for a row that a merge takes off `from`. */
export const writtenOn = (column: string, from: string): SQL =>
  sql`coalesce(${sql.raw(column)}, ${from}::uuid)`;

/**
 * Keep the rows that `to` has no place for, behind the ones that it shows. Runs
 * after `to` got every row that it did not have, and before the rows on `from`
 * go. The rows that waited behind a row of `from` follow it.
 */
export async function keepDuplicates(
  tx: TenantTx,
  { from, to, origin }: { from: string; to: string; origin?: string | undefined },
  now: Date,
  moved: Record<Kind, readonly string[]>,
): Promise<number> {
  const dropped = sql.join(
    KINDS.map(
      ({ kind, table, key }) => sql`
        select ${sql.raw(
          ['tag_id', 'segment_id', 'field_id']
            .map((c) => (c === key ? `l.${c}` : `null::uuid as ${c}`))
            .join(', '),
        )}, to_jsonb(l) || jsonb_build_object('origin_member_id', ${writtenOn('l.origin_member_id', from)})
          as label, ${originOf('l.origin_identity_id', { from, origin })} as origin
        from ${sql.raw(table)} l
        where l.member_id = ${from}::uuid
          and l.${sql.raw(key)} <> all(${sql.param([...moved[kind]])}::uuid[])`,
    ),
    sql` union all `,
  );
  const kept = await tx.execute(sql`
    with behind as (
      select coalesce(max(rank), 0) as rank from label_duplicates where member_id = ${to}::uuid
    )
    insert into label_duplicates
      (member_id, tag_id, segment_id, field_id, label, origin_identity_id, from_member_id, merged_at, rank)
    select ${to}::uuid, d.tag_id, d.segment_id, d.field_id, d.label, d.origin, ${from}::uuid,
      ${now}::timestamptz, behind.rank + 1
    from (${dropped}) d, behind
    returning id`);
  await tx.execute(sql`
    with behind as (
      select coalesce(max(rank), 0) as rank from label_duplicates where member_id = ${to}::uuid
    )
    update label_duplicates d set member_id = ${to}::uuid, rank = behind.rank + d.rank,
      origin_identity_id = ${originOf('d.origin_identity_id', { from, origin })},
      label = d.label || jsonb_build_object('origin_member_id',
        coalesce(d.label ->> 'origin_member_id', ${from}::text))
    from behind where d.member_id = ${from}::uuid`);
  return kept.rows.length;
}

/**
 * Somebody wrote another value for these fields. The value that showed is
 * replaced, and so is one that waited for the same person: the member that the
 * new value is about.
 */
export async function replaceCustomValues(
  tx: TenantTx,
  replaced: readonly { memberId: string; fieldId: string }[],
): Promise<void> {
  if (replaced.length === 0) return;
  const pairs = sql`jsonb_to_recordset(${JSON.stringify(
    replaced.map((r) => ({ member_id: r.memberId, field_id: r.fieldId })),
  )}::jsonb) as r(member_id uuid, field_id uuid)`;
  await tx.execute(sql`
    with cleared as (
      update member_custom_values v set origin_identity_id = null, origin_member_id = null
      from ${pairs}
      where v.member_id = r.member_id and v.field_id = r.field_id
        and coalesce(v.origin_identity_id, v.origin_member_id) is not null
    )
    delete from label_duplicates d using ${pairs}, members m
    where d.member_id = r.member_id and d.field_id = r.field_id and m.id = r.member_id
      and (d.origin_identity_id is null or d.origin_identity_id = m.anchor_identity_id)`);
}

/**
 * A status that a rule of the segment set while these memberships were on
 * another person's member is about that member. Put back what was there before
 * their account came to it.
 */
async function withoutLaterRules(
  tx: TenantTx,
  going: readonly Pick<LabelRow, 'member' | 'key' | 'origin' | 'label'>[],
): Promise<void> {
  const ruled = going.filter(
    (r) => r.origin !== null && r.label.set_by_type === 'system' && r.label.status != null,
  );
  if (ruled.length === 0) return;
  const windows = (await identityWindows(tx, [...new Set(ruled.map((r) => r.origin as string))]))
    .map((w) => ({
      ...w,
      from: w.from === null ? Number.NEGATIVE_INFINITY : w.from.getTime() + SKEW_MS,
      to: w.to === null ? Number.POSITIVE_INFINITY : w.to.getTime() - SKEW_MS,
    }))
    .sort((a, b) => a.from - b.from);
  const { rows: anchored } = await tx.execute<{ account: string; member: string }>(sql`
    select anchor_identity_id as account, id as member from members
    where anchor_identity_id = any(${sql.param([...new Set(ruled.map((r) => r.origin))])}::uuid[])`);
  const own = new Set(anchored.map((m) => `${m.account}|${m.member}`));
  /** Where the account was since it last had a member of its own, up to the row's member. */
  const away = (r: (typeof ruled)[number]) => {
    const all = windows.filter((w) => w.identityId === r.origin);
    const last = all.map((w) => w.memberId).lastIndexOf(r.member);
    if (last < 0) return [];
    let first = last;
    while (first > 0 && !own.has(`${r.origin}|${all[first - 1]?.memberId}`)) first--;
    // Without a member of its own on record, only the last one is sure.
    return all.slice(first === 0 ? last : first, last + 1);
  };
  const stays = new Map(ruled.map((r) => [r, away(r)]));
  const on = [...new Set([...stays.values()].flatMap((all) => all.map((w) => w.memberId)))];
  const { rows } = await tx.execute<{
    member: string;
    key: string;
    before: string | null;
    after: string | null;
    at: Date;
  }>(sql`
    select a.subjects ->> 'memberId' as member, a.subjects ->> 'segmentId' as key,
      a.before ->> 'status' as before, a.after ->> 'status' as after, a.created_at as at
    from audit_events a
    where a.action = 'segment.member_status_changed' and a.actor_type = 'system'
      and a.subjects ->> 'memberId' = any(${sql.param(on)}::text[])
    order by a.created_at desc, a.id desc`);
  for (const [r, spans] of stays) {
    let status = r.label.status as string | null;
    for (const change of rows) {
      const at = new Date(change.at).getTime();
      if (
        change.key === r.key &&
        change.after === status &&
        status !== null &&
        spans.some((w) => w.memberId === change.member && at >= w.from && at <= w.to)
      )
        status = change.before;
    }
    if (status === null) r.label = { ...r.label, status, set_by_type: null, set_by_id: null };
    else r.label = { ...r.label, status };
  }
}

/**
 * Somebody is about to set a status on these members of a segment. A status is
 * about the member, so where a membership shows that came with another person,
 * the member gets its own in front of it. That one goes back with its person,
 * without a status that a rule set for this member.
 */
export async function ownMemberships(
  tx: TenantTx,
  segmentId: string,
  memberIds: readonly string[],
  actor: { type: string; id?: string | null | undefined },
  now: Date,
): Promise<void> {
  const others = await tx.execute<{
    member_id: string;
    origin: string;
    label: Record<string, unknown>;
  }>(sql`
    select s.member_id, s.origin_identity_id as origin, to_jsonb(s) as label from segment_members s join members m on m.id = s.member_id
    where s.segment_id = ${segmentId}::uuid and s.member_id = any(${sql.param([...memberIds])}::uuid[])
      and s.origin_identity_id is distinct from m.anchor_identity_id and s.origin_identity_id is not null`);
  if (others.rows.length === 0) return;
  const which = sql`segment_id = ${segmentId}::uuid
    and member_id = any(${sql.param(others.rows.map((r) => r.member_id))}::uuid[])`;
  await tx.execute(sql`update label_duplicates set rank = rank + 1 where ${which}`);
  await tx.execute(sql`
    insert into label_duplicates
      (member_id, segment_id, label, origin_identity_id, from_member_id, merged_at, rank)
    select member_id, segment_id, to_jsonb(l), origin_identity_id,
      coalesce(origin_member_id, member_id), ${now}::timestamptz, 1
    from segment_members l where ${which}`);
  const theirs = others.rows.map((r) => ({
    member: r.member_id,
    key: segmentId,
    origin: r.origin,
    label: r.label,
  }));
  await withoutLaterRules(tx, theirs);
  for (const [i, r] of theirs.entries())
    if (r.label !== others.rows[i]?.label)
      await tx.execute(sql`
        update label_duplicates set label = ${JSON.stringify(r.label)}::jsonb
        where segment_id = ${segmentId}::uuid and member_id = ${r.member}::uuid and rank = 1`);
  // Its own can wait already, behind the one that shows. The snooze stays: it
  // says when to look at this member again. It is still the other person's.
  const paths = await accountPaths(
    tx,
    others.rows.map((r) => r.origin),
  );
  const about = followUpOfExplicit('l', now, paths);
  const snooze = sql`case when l.snoozed_until is not null and ${about} ? 'snooze'
    then jsonb_build_object('snooze', ${about} -> 'snooze') else '{}'::jsonb end`;
  const own = await tx.execute<{ member_id: string }>(sql`
    with mine as (
      select distinct on (d.member_id) d.member_id, d.segment_id, d.label, d.origin_identity_id,
        m.anchor_identity_id as anchor
      from label_duplicates d join members m on m.id = d.member_id
      where d.segment_id = ${segmentId}::uuid
        and d.member_id = any(${sql.param(others.rows.map((r) => r.member_id))}::uuid[])
        and (d.origin_identity_id is null or d.origin_identity_id = m.anchor_identity_id)
      order by d.member_id, d.rank
    ), gone as (
      delete from label_duplicates d using mine
      where d.member_id = mine.member_id and d.segment_id = mine.segment_id
        and d.origin_identity_id is not distinct from mine.origin_identity_id
    )
    update segment_members l set
      -- Both chose the same day: then it is this member's own, as well.
      follow_up = case when l.snoozed_until = r.snoozed_until
          and coalesce(r.follow_up -> 'snooze' ->> 'account', mine.anchor::text) = mine.anchor::text
        then r.follow_up
        else nullif(coalesce(r.follow_up, '{}'::jsonb) - 'snooze' || ${snooze}, '{}'::jsonb) end, ${sql.raw(
          SEGMENTS.content
            .filter((c) => c !== 'snoozed_until' && c !== 'follow_up')
            .map((c) => (c === 'origin_identity_id' ? `${c} = mine.${c}` : `${c} = r.${c}`))
            .join(', '),
        )}
    from mine, jsonb_populate_record(null::segment_members, mine.label) r
    where l.member_id = mine.member_id and l.segment_id = mine.segment_id
    returning l.member_id`);
  const had = new Set(own.rows.map((r) => r.member_id));
  const without = others.rows.map((r) => r.member_id).filter((id) => !had.has(id));
  if (without.length === 0) return;
  await tx.execute(sql`
    update segment_members l set follow_up = nullif(${snooze}, '{}'::jsonb),
      created_by_type = ${actor.type}::actor_type,
      created_by_id = ${actor.id ?? null}, created_at = ${now}::timestamptz,
      origin_identity_id = null, origin_member_id = null
    where segment_id = ${segmentId}::uuid and member_id = any(${sql.param(without)}::uuid[])`);
}

/** A label that now shows on a member, or stopped showing there. */
export interface LabelChange {
  memberId: string;
  /** The tag, segment or field. */
  key: string;
}

export interface ReturnedLabels {
  tags: { gone: LabelChange[]; arrived: LabelChange[] };
  segments: { gone: LabelChange[]; arrived: LabelChange[] };
  /** Members whose value for the field is another one now, or none. */
  customFields: LabelChange[];
}

interface LabelRow {
  /** Set on a row that waits. */
  id: string | null;
  member: string;
  key: string;
  /** The member that has the row's account now. */
  holder: string;
  label: Record<string, unknown>;
  origin: string | null;
  rank: number;
  /** Where a waiting row was until the merge at `merged`. */
  from: string;
  merged: string | null;
}

/** What is on these members: each row that shows, then the ones behind it. */
async function labelRows(
  tx: TenantTx,
  { table, key }: KindOf,
  members: readonly string[],
): Promise<LabelRow[]> {
  const ids = sql`${sql.param([...members])}::uuid[]`;
  const rows = await tx.execute<LabelRow & Record<string, unknown>>(sql`
    with here as (
      select null::uuid as id, member_id, ${sql.raw(key)} as key, to_jsonb(l) as label,
        origin_identity_id, 0 as rank, member_id as from_member_id, null::timestamptz as merged_at
      from ${sql.raw(table)} l where member_id = any(${ids})
      union all
      select id, member_id, ${sql.raw(key)}, label, origin_identity_id, rank, from_member_id, merged_at
      from label_duplicates where member_id = any(${ids}) and ${sql.raw(key)} is not null
    )
    select h.id, h.member_id as member, h.key, coalesce(i.member_id, h.member_id) as holder,
      h.label, h.origin_identity_id as origin, h.rank, h.from_member_id as "from",
      to_jsonb(h.merged_at) #>> '{}' as merged
    from here h left join identities i on i.id = h.origin_identity_id
    order by h.rank, h.member_id, h.key`);
  return rows.rows;
}

const placeOf = (r: { member: string; key: string }) => `${r.member}|${r.key}`;
const json = (rows: readonly unknown[]) => sql`${JSON.stringify(rows)}::jsonb`;
/** One statement carries at most this many rows of JSON. */
const BATCH = 2000;
function* batches<T>(rows: readonly T[]): Generator<T[]> {
  for (let i = 0; i < rows.length; i += BATCH) yield rows.slice(i, i + BATCH);
}

/**
 * Write what changed between `before` and `after`: for each member and key, the
 * first row shows and the others wait behind it. Returns the places where
 * another row shows now, or none.
 */
async function arrange(
  tx: TenantTx,
  { table, key, primary, content }: KindOf,
  before: readonly LabelRow[],
  after: ReadonlyMap<string, readonly LabelRow[]>,
  now: Date,
): Promise<{ gone: LabelChange[]; written: { place: LabelChange; row: LabelRow }[] }> {
  const shown = new Map(before.filter((r) => r.id === null).map((r) => [placeOf(r), r]));
  const written: { place: LabelChange; row: LabelRow }[] = [];
  const waiting: Record<string, unknown>[] = [];
  const moved = new Set<string>();
  for (const [place, rows] of after) {
    const [memberId, at] = place.split('|') as [string, string];
    // The rows that stay here keep their order, and the others come after them.
    const last = Math.max(0, ...rows.filter((r) => r.member === memberId).map((r) => r.rank));
    for (const [i, row] of rows.entries()) {
      if (i === 0) {
        if (shown.get(place) !== row) written.push({ place: { memberId, key: at }, row });
        if (row.id !== null) moved.add(row.id);
      } else if (row.id === null || row.member !== memberId) {
        // It arrived here, or another row shows in its place now.
        if (row.id !== null) moved.add(row.id);
        waiting.push({
          member_id: memberId,
          [key]: at,
          label: row.label,
          origin_identity_id: row.origin,
          from_member_id: row.from,
          merged_at: row.merged ?? now.toISOString(),
          rank: last + i,
        });
      }
    }
  }
  const gone = [...shown.keys()]
    .filter((place) => (after.get(place)?.length ?? 0) === 0)
    .map((place) => {
      const [memberId, at] = place.split('|') as [string, string];
      return { memberId, key: at };
    });
  const list = (columns: readonly string[]) => sql.raw(columns.join(', '));
  for (const rows of batches(written))
    await tx.execute(sql`
      insert into ${sql.raw(table)} (${list([...primary, ...content])})
      select ${list([...primary, ...content])}
      from jsonb_populate_recordset(null::${sql.raw(table)}, ${json(
        rows.map(({ place, row }) => ({
          // Waiting rows saved before array support contain scalar text.
          ...(table === 'member_custom_values' ? { is_array: false } : {}),
          ...row.label,
          member_id: place.memberId,
          origin_identity_id: row.origin,
        })),
      )})
      on conflict (${list(primary)}) do update set ${sql.raw(
        content.map((c) => `${c} = excluded.${c}`).join(', '),
      )}`);
  for (const ids of batches([...moved]))
    await tx.execute(sql`delete from label_duplicates where id = any(${sql.param(ids)}::uuid[])`);
  for (const rows of batches(gone))
    await tx.execute(sql`
      delete from ${sql.raw(table)} l using jsonb_to_recordset(${json(rows)}) as g("memberId" uuid, key uuid)
      where l.member_id = g."memberId" and l.${sql.raw(key)} = g.key`);
  for (const rows of batches(waiting))
    await tx.execute(sql`
      insert into label_duplicates
        (member_id, ${sql.raw(key)}, label, origin_identity_id, from_member_id, merged_at, rank)
      select member_id, ${sql.raw(key)}, label, origin_identity_id, from_member_id, merged_at, rank
      from jsonb_populate_recordset(null::label_duplicates, ${json(rows)})`);
  return { gone, written };
}

/**
 * Take away the memberships that merges made, where the ones they stood in front
 * of have gone. The status goes back on the filter's membership, with what
 * somebody changed since. One of another person waits on the membership that the
 * merge closed for them, as if it had been the filter's alone.
 */
async function dropMadeByMerge(
  tx: TenantTx,
  after: Map<string, LabelRow[]>,
  now: Date,
): Promise<void> {
  const dropped: LabelRow[] = [];
  for (const [place, rows] of after)
    if (rows.length > 0 && rows.every(madeByMerge)) {
      dropped.push(...rows);
      after.set(place, []);
    }
  const shown = dropped.filter((r) => r.id === null);
  for (const rows of batches(shown))
    await tx.execute(sql`
      update segment_memberships sm set status = r.status, set_by_type = r.set_by_type,
        set_by_id = r.set_by_id, snoozed_until = r.snoozed_until, follow_up = r.follow_up
      from jsonb_populate_recordset(null::segment_members, ${json(rows.map((r) => r.label))}) r
      join members m on m.id = r.member_id
      where sm.segment_id = r.segment_id and sm.member_id = r.member_id and sm.left_at is null
        and (r.origin_identity_id is null or r.origin_identity_id = m.anchor_identity_id)`);
  for (const rows of batches(dropped.filter((r) => r.origin !== null))) {
    const paths = await accountPaths(
      tx,
      rows.map((r) => r.origin),
    );
    await tx.execute(sql`
      with theirs as materialized (
        select r.*, ${followUpOfExplicit('r', now, paths)} as about, m.anchor_identity_id as behind
        from jsonb_populate_recordset(null::segment_members, ${json(
          rows.map((r) => ({
            ...r.label,
            member_id: r.member,
            origin_identity_id: r.origin,
            origin_member_id: r.label.origin_member_id ?? r.from,
          })),
        )}) r
        join members m on m.id = r.member_id
        where r.origin_identity_id is distinct from m.anchor_identity_id
      ), own as (
        -- What the row only borrowed is on the other person's too, if they have one.
        select t.*, (select jsonb_object_agg(key, value || '{"waits": true}'::jsonb)
          from jsonb_each(t.about)
          where value ->> 'account' = t.origin_identity_id::text or not exists (
            select 1 from (
              select member_id, origin_identity_id from segment_members
              where segment_id = t.segment_id
              union all select member_id, origin_identity_id from label_duplicates
              where segment_id = t.segment_id) s
            join members h on h.id = s.member_id
            where coalesce(s.origin_identity_id, h.anchor_identity_id)::text
              = value ->> 'account')) as mine
        from theirs t
      )
      update segment_memberships sm set
        status = case when t.lent then null else t.status end,
        set_by_type = case when t.lent then null else t.set_by_type end,
        set_by_id = case when t.lent then null else t.set_by_id end,
        snoozed_until = case when t.mine ? 'snooze' then t.snoozed_until end,
        waits_behind = t.behind, follow_up = t.mine
      from (select own.*, own.about ? 'status' and not own.mine ? 'status' as lent from own) t
      where t.mine is not null and sm.id = (
        select c.id from segment_memberships c
        where c.segment_id = t.segment_id and c.member_id = t.origin_member_id
          and c.left_at is not null and c.left_reason ->> 'by' = 'merged'
        order by c.left_at desc limit 1)`);
  }
  const waited = dropped.flatMap((r) => (r.id === null ? [] : [r.id]));
  for (const ids of batches(waited))
    await tx.execute(sql`delete from label_duplicates where id = any(${sql.param(ids)}::uuid[])`);
}

/**
 * Give each label and note on these members to the member that has its account
 * now. `members` are the ones that just came apart and the ones that came out
 * of them; a row whose account is on any other member stays. Segment
 * memberships (`segment_memberships`) are the caller's.
 */
export async function returnMemberLabels(
  tx: TenantTx,
  members: readonly string[],
  now: Date,
  options: { groupId?: string; reason?: string } = {},
): Promise<ReturnedLabels> {
  const inside = new Set(members);
  const out: ReturnedLabels = {
    tags: { gone: [], arrived: [] },
    segments: { gone: [], arrived: [] },
    customFields: [],
  };
  /** What moved, by the pair of members, for the audit trail. */
  const moves = new Map<string, Record<Kind | 'notes', string[]> & { from: string; to: string }>();
  const record = (kind: Kind | 'notes', from: string, to: string, key?: string) => {
    if (from === to) return;
    const pair = `${from}|${to}`;
    const move = moves.get(pair) ?? {
      from,
      to,
      tags: [],
      segments: [],
      customFields: [],
      notes: [],
    };
    // A pair without a key: a row went there, and waits behind another one.
    if (key !== undefined) move[kind].push(key);
    moves.set(pair, move);
  };

  for (const kind of KINDS) {
    const before = await labelRows(tx, kind, members);
    const goes = (r: LabelRow) => (inside.has(r.holder) ? r.holder : r.member);
    if (kind.kind === 'segments')
      await withoutLaterRules(
        tx,
        before.filter((r) => r.id === null && goes(r) !== r.member),
      );
    const touched = new Set(before.filter((r) => goes(r) !== r.member).map((r) => r.key));
    if (touched.size === 0) continue;
    // Whole keys, because a row can arrive where another one shows already.
    const rows = before.filter((r) => touched.has(r.key));
    const after = new Map<string, LabelRow[]>();
    for (const own of [true, false])
      for (const row of rows) {
        const to = goes(row);
        if ((to === row.member) !== own) continue;
        const place = `${to}|${row.key}`;
        after.set(place, [...(after.get(place) ?? []), row]);
      }
    if (kind.kind === 'segments') await dropMadeByMerge(tx, after, now);
    const { gone, written } = await arrange(tx, kind, rows, after, now);
    const had = new Map(rows.filter((r) => r.id === null).map((r) => [placeOf(r), r]));
    for (const { place, row } of written) record(kind.kind, row.from, place.memberId, place.key);
    for (const row of rows) if (goes(row) !== row.member) record(kind.kind, row.member, goes(row));
    if (kind.kind === 'customFields')
      out.customFields = [
        ...gone,
        ...written
          .filter(({ place, row }) => {
            const previous = had.get(`${place.memberId}|${place.key}`)?.label;
            return (
              previous?.value !== row.label.value ||
              (previous?.is_array ?? false) !== (row.label.is_array ?? false)
            );
          })
          .map(({ place }) => place),
      ];
    else
      out[kind.kind] = {
        gone,
        arrived: written
          .filter(({ place }) => !had.has(`${place.memberId}|${place.key}`))
          .map(({ place }) => place),
      };
  }

  const notes = await tx.execute<{ id: string; from: string; to: string }>(sql`
    update notes n set member_id = o.holder
    from (
      select n.id, n.member_id as was, i.member_id as holder
      from notes n join identities i on i.id = n.origin_identity_id
      where n.member_id = any(${sql.param([...members])}::uuid[])
        and i.member_id = any(${sql.param([...members])}::uuid[]) and i.member_id <> n.member_id
    ) o
    where n.id = o.id
    returning n.id, o.was as "from", o.holder as "to"`);
  for (const n of notes.rows) record('notes', n.from, n.to, n.id);

  if (moves.size > 0) {
    const count = (kind: Kind | 'notes') =>
      [...moves.values()].reduce((sum, m) => sum + m[kind].length, 0);
    await tx.insert(auditEvents).values({
      actorType: 'system',
      action: 'member.labels_adopted',
      groupId: options.groupId ?? null,
      subjects: {
        moves: [...moves.values()].map((m) => ({ ...m, returned: true, tracked: true })),
      },
      before: null,
      after: {
        tags: count('tags'),
        segments: count('segments'),
        customValues: count('customFields'),
        ...(count('notes') > 0 ? { notes: count('notes') } : {}),
      },
      reason: options.reason ?? 'an undone merge: back to the accounts they came with',
      createdAt: now,
    });
  }
  return out;
}

/** Take these rows off, and show what waits behind each of them (erasure only). */
export async function uncoverLabels(
  tx: TenantTx,
  kindName: Kind,
  rows: readonly LabelChange[],
  now: Date,
): Promise<void> {
  if (rows.length === 0) return;
  const kind = KINDS.find((k) => k.kind === kindName) as KindOf;
  const wanted = new Set(rows.map((r) => `${r.memberId}|${r.key}`));
  const before = (await labelRows(tx, kind, [...new Set(rows.map((r) => r.memberId))])).filter(
    (r) => wanted.has(placeOf(r)),
  );
  const after = new Map<string, LabelRow[]>();
  for (const row of before)
    if (row.id !== null) after.set(placeOf(row), [...(after.get(placeOf(row)) ?? []), row]);
  const { written } = await arrange(tx, kind, before, after, now);
  const guests = new Set(
    before.filter((r) => r.id === null && r.origin !== null).map((r) => placeOf(r)),
  );
  // A later erasure has to know whose the row is that shows now.
  if (written.length > 0)
    await tx.insert(auditEvents).values({
      actorType: 'system',
      action: 'member.labels_adopted',
      subjects: {
        moves: written.map(({ place, row }) => ({
          from: row.from,
          to: place.memberId,
          tags: [],
          segments: [],
          customFields: [],
          notes: [],
          [kindName]: [place.key],
          returned: true,
          replaced: guests.has(`${place.memberId}|${place.key}`),
          tracked: true,
        })),
      },
      before: null,
      after: null,
      reason: 'an erasure took off the label in front of it',
      createdAt: now,
    });
}
