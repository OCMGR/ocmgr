/**
 * Does what this workspace stores still add up?
 *
 * Each rule is something that has to be true of the stored graph whatever a
 * source sent and whatever anybody did, such as "every account is on a live
 * member" or "a member's record is what their accounts say". The tests hold
 * the code to the same rules; this reads them off a running instance, where
 * the data is real. It reads only, and never repairs: a broken rule is a fault
 * to find, and a repair would hide it.
 *
 * Some rules hold only once the work behind a change has finished, so one pass
 * can find rows that are merely mid-way. Pass what one pass found to a later
 * one, and it keeps what both found.
 *
 * Ids only. No rule returns a value anybody typed.
 */
import { randomUUID } from 'node:crypto';
import { BLOCKING_KEY_VERSION, SegmentFilterError } from '@ocmgr/core';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { HELD_UNTIL_ACTIVE } from './connection-status.js';
import { memberNotErasedSql, notErasureTombstoneSql } from './erasedGuard.js';
import { derivationSql } from './organisations.js';
import { buildProfiles } from './profiles.js';
import { segmentPredicate } from './segment-filter.js';
import { isBrokenFilterAt } from './segment-membership.js';

/** What one rule keeps of what it found: enough to start from, and a bound on the rest. */
export const DATA_CHECK_LIMIT = 1_000;
/** Members whose record one pass builds again. A different run of them each time. */
export const DATA_CHECK_PROFILES = 1_000;
/** One rule's budget. A rule that needs longer is reported as not finished. */
export const DATA_CHECK_RULE_TIMEOUT = '120s';
/** Work still owed after this long is stuck rather than busy. */
const OVERDUE = sql`interval '1 day'`;

export const DataCheckRule = z.object({
  rule: z.string(),
  /** What should be true. */
  says: z.string(),
  /** How many rows break it, up to {@link DATA_CHECK_LIMIT}. Null: the rule did not finish. */
  broken: z.number().int().nullable(),
});
export type DataCheckRule = z.infer<typeof DataCheckRule>;

export interface DataCheckFinding extends DataCheckRule {
  /** What breaks it, as ids. Never stored. */
  ids: string[];
}

interface Rule {
  name: string;
  says: string;
  find(tx: TenantTx, only?: readonly string[]): Promise<string[]>;
}

const query =
  (select: SQL) =>
  async (tx: TenantTx): Promise<string[]> =>
    (
      await tx.execute<{ id: string }>(
        sql`select broken.id::text as id from (${select}) broken order by 1 limit ${DATA_CHECK_LIMIT}`,
      )
    ).rows.map((row) => row.id);

/** Accounts on one member that no chain of open links joins. */
async function unlinkedAccounts(tx: TenantTx): Promise<string[]> {
  const rows = (
    await tx.execute<{ member: string; id: string; linked: string[] | null }>(sql`
      select i.member_id as member, i.id, l.linked
      from identities i
      left join (
        select a_identity_id as id, array_agg(b_identity_id) as linked
        from links where removed_at is null group by 1
      ) l on l.id = i.id
      where i.member_id in (
        select member_id from identities group by member_id having count(*) > 1)`)
  ).rows;
  const parent = new Map(rows.map((row) => [row.id, row.id]));
  const root = (id: string): string => {
    let at = id;
    for (let up = parent.get(at); up !== undefined && up !== at; up = parent.get(at)) {
      parent.set(at, parent.get(up) ?? up);
      at = up;
    }
    return at;
  };
  for (const row of rows)
    for (const other of row.linked ?? [])
      if (parent.has(other)) parent.set(root(row.id), root(other));
  const roots = new Map<string, string>();
  const broken = new Set<string>();
  for (const row of rows) {
    const first = roots.get(row.member);
    if (first === undefined) roots.set(row.member, root(row.id));
    else if (first !== root(row.id)) broken.add(row.member);
  }
  return [...broken].sort().slice(0, DATA_CHECK_LIMIT);
}

/** Members whose stored record is not what their accounts say, in one run of members. */
async function staleProfiles(tx: TenantTx, only?: readonly string[]): Promise<string[]> {
  const from = randomUUID();
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from members m
    where m.status = 'active' and m.derived_dirty_at is null and ${notErasureTombstoneSql(sql`m.id`)}
      ${only ? sql`and m.id = any(${sql.param([...only])}::uuid[])` : sql``}
    order by m.id < ${from}::uuid, m.id limit ${DATA_CHECK_PROFILES}`);
  const ids = rows.rows.map((row) => row.id);
  const stale: string[] = [];
  for (let at = 0; at < ids.length; at += 100)
    for (const { memberId, fields } of await buildProfiles(tx, ids.slice(at, at + 100)))
      if (fields.length) stale.push(memberId);
  return stale;
}

/** Everybody a saved filter and its stored membership disagree about, as `segment:member`. */
async function segmentDifferences(tx: TenantTx): Promise<string[]> {
  const segments = await tx
    .select({
      id: schema.segments.id,
      definition: schema.segments.definition,
      evaluatedAt: schema.segments.evaluatedAt,
    })
    .from(schema.segments)
    .where(sql`deleted_at is null and evaluated_at is not null and announce_left_at is null`)
    .orderBy(schema.segments.id);
  const out: string[] = [];
  for (const segment of segments) {
    if (isBrokenFilterAt(segment.evaluatedAt)) continue;
    const predicate = await segmentPredicate(
      tx,
      segment.definition as Parameters<typeof segmentPredicate>[1],
    ).catch((error: unknown) => {
      // Its owner has to mend it, and the segment says so itself.
      if (error instanceof SegmentFilterError) return null;
      throw error;
    });
    if (predicate === null) continue;
    const found = await query(sql`
      with wanted as (
        select m.id as member_id from members m
        left join member_profiles p on p.workspace_id = m.workspace_id and p.member_id = m.id
        where m.status = 'active' and ${memberNotErasedSql(sql`m.id`)} and ${predicate}
        union select member_id from segment_members where segment_id = ${segment.id}::uuid
      ), stored as (
        select member_id from segment_memberships
        where segment_id = ${segment.id}::uuid and left_at is null
      )
      select coalesce(w.member_id, s.member_id) as id
      from wanted w full join stored s on s.member_id = w.member_id
      where w.member_id is null or s.member_id is null`)(tx);
    for (const member of found) {
      out.push(`${segment.id}:${member}`);
      if (out.length === DATA_CHECK_LIMIT) return out;
    }
  }
  return out;
}

const RULES: readonly Rule[] = [
  {
    name: 'accounts_on_live_members',
    says: 'Every account is on a member who was not merged away.',
    find: query(sql`select i.id from identities i join members m on m.id = i.member_id
      where m.status <> 'active'`),
  },
  {
    name: 'merged_members_lead_somewhere',
    says: 'Every merged member leads to a live one.',
    find: query(sql`with recursive reached(id) as (
        select id from members where status = 'active'
        union all select m.id from members m join reached r on m.merged_into = r.id
      ) select id from members except select id from reached`),
  },
  {
    name: 'members_have_accounts',
    says: 'Every live member has an account.',
    find: query(sql`select m.id from members m where m.status = 'active'
      and not exists (select 1 from identities i where i.member_id = m.id)`),
  },
  {
    name: 'links_stay_inside_a_member',
    says: 'Two linked accounts are on the same member.',
    find: query(sql`select l.id from links l
      join identities a on a.id = l.a_identity_id join identities b on b.id = l.b_identity_id
      where l.removed_at is null and a.member_id <> b.member_id`),
  },
  {
    name: 'members_are_held_together_by_links',
    says: 'The accounts of one member are joined by links.',
    find: unlinkedAccounts,
  },
  {
    name: 'not_the_same_is_kept',
    says: 'Two accounts somebody called different people are on different members.',
    find: query(sql`select n.id from negative_assertions n
      join identities a on a.id = n.a_identity_id join identities b on b.id = n.b_identity_id
      where n.revoked_at is null and a.member_id = b.member_id`),
  },
  {
    name: 'last_seen_is_the_latest',
    says: 'A member was last seen when their latest account was.',
    find: query(sql`select m.id from members m
      left join (select member_id, max(last_seen) as at from identities group by 1) i
        on i.member_id = m.id
      where m.status = 'active' and m.last_seen is distinct from i.at`),
  },
  {
    name: 'records_match_accounts',
    says: 'A member’s record is what their accounts say now.',
    find: staleProfiles,
  },
  {
    name: 'organisations_have_the_right_people',
    says: 'Organisations list the members whose addresses and groups name them.',
    find: query(sql`select distinct coalesce(d.member_id, s.member_id) as id
      from (${derivationSql(null)}) d
      full join (
        select om.member_id, o.key from organisation_members om
        join organisations o on o.id = om.organisation_id where not om.erasure_pending
      ) s on s.member_id = d.member_id and s.key = d.key
      join members m on m.id = coalesce(d.member_id, s.member_id)
      where (d.member_id is null or s.member_id is null)
        and m.status = 'active' and m.derived_dirty_at is null`),
  },
  {
    name: 'organisation_counts_add_up',
    says: 'An organisation’s member count is the number of members listed in it.',
    find: query(sql`select o.id from organisations o
      left join (select organisation_id, count(*) as n from organisation_members group by 1) m
        on m.organisation_id = o.id
      where o.member_count <> coalesce(m.n, 0)`),
  },
  {
    name: 'segments_match_their_filters',
    says: 'A segment holds the members its filter selects and those added by hand.',
    find: segmentDifferences,
  },
  {
    name: 'segments_hold_live_members',
    says: 'Nobody merged away is still in a segment.',
    find: query(sql`select s.id from segment_memberships s join members m on m.id = s.member_id
      where s.left_at is null and m.status <> 'active'`),
  },
  {
    name: 'accounts_can_be_matched',
    says: 'Every account’s matching keys are in the form this version uses.',
    find: query(sql`select distinct identity_id as id from identity_keys
      where key_version is distinct from ${BLOCKING_KEY_VERSION}::int`),
  },
  {
    name: 'key_counts_add_up',
    says: 'The counts matching relies on are the number of keys there are.',
    find: query(sql`select coalesce(k.kind, c.kind) || ':' || md5(coalesce(k.value, c.value)) as id
      from (select kind::text, value, count(*) as n from identity_keys group by 1, 2) k
      full join (select kind::text, value, n from identity_key_counts where n <> 0) c
        on c.kind = k.kind and c.value = k.value
      where k.n is distinct from c.n`),
  },
  {
    name: 'changes_reach_lists',
    says: 'A changed member reaches organisations and segments within a day.',
    find: query(sql`select id from members where derived_dirty_at < now() - ${OVERDUE}`),
  },
  {
    name: 'deliveries_are_finished',
    says: 'Every delivery to an active source is read within a day.',
    find: query(sql`select e.id from inbound_events e join connections c on c.id = e.connection_id
      where e.status = 'received' and e.received_at < now() - ${OVERDUE} and c.status = 'active'
        and e.next_attempt_at is distinct from ${HELD_UNTIL_ACTIVE.toISOString()}::timestamptz`),
  },
  {
    name: 'erased_people_stay_erased',
    says: 'Nothing is kept about somebody who was erased.',
    find: query(sql`with erased as (
        select distinct (subjects->>'memberId')::uuid as id from audit_events
        where action = 'member.redacted' and subjects->>'memberId' is not null)
      select e.id from erased e where
        exists (select 1 from identities i join observations o on o.identity_id = i.id
          where i.member_id = e.id and o.value is not null)
        or exists (select 1 from notes n where n.member_id = e.id and n.body <> '')
        or exists (select 1 from member_custom_values v where v.member_id = e.id and v.value is not null)
        or exists (select 1 from member_tags t where t.member_id = e.id)`),
  },
];

export const DATA_CHECK_RULES: readonly string[] = RULES.map((rule) => rule.name);

/** `statement_timeout`, or the transaction's own budget. */
const ranOut = (error: unknown): boolean => {
  for (let at = error; at instanceof Error; at = at.cause)
    if ((at as { code?: unknown }).code === '57014') return true;
  return false;
};

/** One pass over every rule, each in a transaction of its own. */
export async function checkData(
  db: Pick<TenantDb, 'tenant'>,
  workspaceId: string,
  only?: Readonly<Record<string, readonly string[]>>,
): Promise<DataCheckFinding[]> {
  const out: DataCheckFinding[] = [];
  for (const { name, says, find } of RULES) {
    const first = only?.[name];
    if (only && !first?.length) {
      out.push({ rule: name, says, broken: 0, ids: [] });
      continue;
    }
    try {
      const found = await db.tenant(workspaceId, async (tx) => {
        await tx.execute(sql`set transaction read only`);
        await tx.execute(sql.raw(`set local statement_timeout = '${DATA_CHECK_RULE_TIMEOUT}'`));
        return find(tx, first);
      });
      const ids = first ? found.filter((id) => first.includes(id)) : found;
      out.push({ rule: name, says, broken: ids.length, ids });
    } catch (error) {
      if (!ranOut(error)) throw error;
      out.push({ rule: name, says, broken: null, ids: [] });
    }
  }
  return out;
}
