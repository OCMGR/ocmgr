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
import { SegmentFilterError } from '@ocmgr/core';
import { schema, type TenantDb, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { STOPPED_DELIVERY } from './constants.js';
import { memberNotErasedSql, notErasureTombstoneSql } from './erasedGuard.js';
import { changedProfileFields } from './event-deltas.js';
import { keysBehind } from './key-version.js';
import { derivationSql } from './organisations.js';
import { buildProfiles } from './profiles.js';
import { segmentPredicate } from './segment-filter.js';
import { isBrokenFilterAt } from './segment-membership.js';

/** What one rule keeps of what it found: enough to start from, and a bound on the rest. */
export const DATA_CHECK_LIMIT = 1_000;
/** Members whose record one pass builds again. A different run of them each time. */
export const DATA_CHECK_PROFILES = 1_000;
/** One rule's budget, in seconds. A rule that needs longer is reported as not finished. */
export const DATA_CHECK_RULE_SECONDS = 120;
/** Work still owed after this long is stuck rather than busy. */
const OVERDUE = sql`interval '1 day'`;

export const DataCheckRule = z.object({
  rule: z.string(),
  /** What should be true. */
  says: z.string(),
  /** How many rows break it, up to {@link DATA_CHECK_LIMIT}. Null: not known, such as when it ran out of time. */
  broken: z.number().int().nullable(),
});
export type DataCheckRule = z.infer<typeof DataCheckRule>;

export interface DataCheckFinding extends DataCheckRule {
  /** What breaks it, as ids. Never stored. */
  ids: string[];
}

/** What to look at again. Absent, everything. */
type Only = readonly string[] | undefined;

interface Rule {
  name: string;
  says: string;
  /**
   * Null when this cannot be told at the moment. `inTime` throws once the
   * rule's budget is spent: a rule of many statements asks between them.
   */
  find(tx: TenantTx, only: Only, inTime: () => void): Promise<string[] | null>;
}

const among = (id: SQL, only: Only): SQL =>
  only ? sql`${id} = any(${sql.param([...only])}::text[])` : sql`true`;

const query =
  (select: SQL) =>
  async (tx: TenantTx, only?: Only): Promise<string[]> =>
    (
      await tx.execute<{ id: string }>(
        sql`select broken.id::text as id from (${select}) broken
          where ${among(sql`broken.id::text`, only)} order by 1 limit ${DATA_CHECK_LIMIT}`,
      )
    ).rows.map((row) => row.id);

/**
 * Turning off a connection's CRM clears lists the accounts whose members are
 * to be built again (`crm-clear-jobs.ts`). Until then they are out of date.
 */
const notAwaitingRebuild = (member: SQL): SQL => sql`not exists (
  select 1 from identities w join crm_clear_rebuilds c on c.identity_id = w.id
  where w.member_id = ${member})`;
/** Worked out from a picture after the account is stored. They reach the record when it next changes. */
const LATER_FIELDS = new Set(['avatar_hash', 'avatar_kind']);

/** Accounts on one member that no chain of open links joins. */
async function unlinkedAccounts(tx: TenantTx, only: Only): Promise<string[]> {
  const rows = (
    await tx.execute<{ member: string; id: string; linked: string[] | null }>(sql`
      select i.member_id as member, i.id, l.linked
      from identities i
      left join (
        select a_identity_id as id, array_agg(b_identity_id) as linked
        from links where removed_at is null group by 1
      ) l on l.id = i.id
      where i.member_id in (
        select member_id from identities where ${among(sql`member_id::text`, only)}
        group by member_id having count(*) > 1)`)
  ).rows;
  // A crossing link is a separate fault. It must never join components via
  // another member who happens to be in this pass's selection.
  const nodes = new Map(rows.map(({ id, member }) => [id, { member, parent: id }]));
  const root = (id: string): string => {
    let at = id;
    for (let node = nodes.get(at); node && node.parent !== at; node = nodes.get(at)) {
      at = node.parent;
      node.parent = nodes.get(at)?.parent ?? at;
    }
    return at;
  };
  for (const row of rows)
    for (const other of row.linked ?? []) {
      if (nodes.get(other)?.member !== row.member) continue;
      const left = nodes.get(root(row.id));
      if (left) left.parent = root(other);
    }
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
async function staleProfiles(tx: TenantTx, only: Only, inTime: () => void): Promise<string[]> {
  const from = randomUUID();
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from members m
    where m.status = 'active' and m.derived_dirty_at is null and ${notErasureTombstoneSql(sql`m.id`)}
      and ${notAwaitingRebuild(sql`m.id`)} and ${among(sql`m.id::text`, only)}
    order by m.id < ${from}::uuid, m.id limit ${DATA_CHECK_PROFILES}`);
  const stale = async (ids: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (let at = 0; at < ids.length; at += 100) {
      inTime();
      const batch = ids.slice(at, at + 100);
      // Only the checker needs the stored explanations. Keep this extra
      // read off the profile writer's path and out of member event deltas.
      const stored = await tx.execute<{ member_id: string; why: Record<string, unknown> }>(sql`
        select member_id, why from member_profiles
        where member_id = any(${sql.param(batch)}::uuid[])`);
      const why = new Map(stored.rows.map((row) => [row.member_id, row.why]));
      for (const { memberId, fields, profile } of await buildProfiles(tx, batch)) {
        const explanations = changedProfileFields(why.get(memberId) ?? {}, profile.why);
        if ([...fields, ...explanations].some((field) => !LATER_FIELDS.has(field)))
          out.push(memberId);
      }
    }
    return out;
  };
  // Twice, because one that changed between two reads looks out of date once.
  return stale(await stale(rows.rows.map((row) => row.id)));
}

/**
 * Everybody a saved filter and its stored membership disagree about, as
 * `segment:extra:member:since` or `segment:missing:member:since`, where since is
 * when they last entered or left. A filter such as "active in the last day" runs
 * ahead of its hourly refresh, so somebody near its limit can be rightly out of
 * step at two looks. If a refresh moved them in between, that is two findings.
 */
async function segmentDifferences(tx: TenantTx, only: Only, inTime: () => void): Promise<string[]> {
  const segments = await tx
    .select({
      id: schema.segments.id,
      definition: schema.segments.definition,
      evaluatedAt: schema.segments.evaluatedAt,
    })
    .from(schema.segments)
    .where(
      sql`deleted_at is null and evaluated_at is not null and refresh_queued_at is null and announce_left_at is null
        and ${among(
          sql`id::text`,
          only?.map((id) => id.slice(0, id.indexOf(':'))),
        )}`,
    )
    .orderBy(schema.segments.id);
  const out: string[] = [];
  for (const segment of segments) {
    if (isBrokenFilterAt(segment.evaluatedAt)) continue;
    inTime();
    const predicate = await segmentPredicate(
      tx,
      segment.definition as Parameters<typeof segmentPredicate>[1],
    ).catch((error: unknown) => {
      // Its owner has to mend it, and the segment says so itself.
      if (error instanceof SegmentFilterError) return undefined;
      throw error;
    });
    if (predicate === undefined) continue;
    // A valid manual segment has no filter matches, but still has explicit members.
    const found = await query(sql`
      with wanted as (
        select m.id as member_id from members m
        left join member_profiles p on p.workspace_id = m.workspace_id and p.member_id = m.id
        where m.status = 'active' and ${memberNotErasedSql(sql`m.id`)} and ${predicate ?? sql`false`}
        union select member_id from segment_members where segment_id = ${segment.id}::uuid
      ), stored as (
        select member_id, entered_at from segment_memberships
        where segment_id = ${segment.id}::uuid and left_at is null
      )
      select ${segment.id}::text || case when s.member_id is null
          then ':missing:' || w.member_id || ':' || coalesce((select extract(epoch from max(p.left_at))
            from segment_memberships p
            where p.segment_id = ${segment.id}::uuid and p.member_id = w.member_id)::text, 'never')
          else ':extra:' || s.member_id || ':' || extract(epoch from s.entered_at)::text end as id
      from wanted w full join stored s on s.member_id = w.member_id
      where w.member_id is null or s.member_id is null`)(tx, only);
    for (const id of found) {
      out.push(id);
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
    says: 'A member’s record and its explanations match their accounts.',
    find: staleProfiles,
  },
  {
    name: 'organisations_have_the_right_people',
    says: 'Organisations list the members whose addresses and groups name them.',
    // The whole workspace is read, so joining row by row is never the quick way,
    // whatever statistics a large import has left behind.
    find: (tx, only) =>
      withPlanRecovery(tx, 'joins', () =>
        query(sql`select distinct coalesce(d.member_id, s.member_id) as id
          from (${derivationSql(null)}) d
          full join (
            select om.member_id, o.key from organisation_members om
            join organisations o on o.id = om.organisation_id where not om.erasure_pending
          ) s on s.member_id = d.member_id and s.key = d.key
          join members m on m.id = coalesce(d.member_id, s.member_id)
          where (d.member_id is null or s.member_id is null) and m.derived_dirty_at is null
            and not exists (select 1 from members survivor where survivor.id = m.merged_into
              and survivor.derived_dirty_at is not null)
            and ${notAwaitingRebuild(sql`m.id`)}`)(tx, only),
      ),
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
    name: 'key_counts_add_up',
    says: 'Each matching key has the correct account count. Only the affected key kinds are shown.',
    find: async (tx, only) => {
      // Older queued checks only named a kind. They cannot confirm a particular row.
      if (only?.some((id) => !id.includes(':')) || (await keysBehind(tx))) return null;
      // The keys themselves can be names or addresses. Identify a mismatch by
      // the count row version, or by a contributing row when the count is missing.
      // A rewrite between passes requires fresh confirmation on the next run.
      return query(sql`
        select coalesce(k.kind, c.kind)::text || ':' || coalesce(
          'count:' || c.row_xmin::text || ':' || c.row_tid::text,
          (select 'key:' || i.xmin::text || ':' || i.ctid::text
             from identity_keys i where i.kind = k.kind and i.value = k.value
             order by i.identity_id limit 1)
        ) as id
        from (select kind, value, count(*) as n from identity_keys group by 1, 2) k
        full join (select kind, value, n, xmin as row_xmin, ctid as row_tid
                   from identity_key_counts where n <> 0) c
          on c.kind = k.kind and c.value = k.value
        where k.n is distinct from c.n`)(tx, only);
    },
  },
  {
    name: 'changes_reach_lists',
    says: 'A changed member reaches organisations and segments within a day.',
    find: query(sql`select id from members where derived_dirty_at < now() - ${OVERDUE}
      union select i.member_id from crm_clear_rebuilds c join identities i on i.id = c.identity_id
      where c.requested_at < now() - ${OVERDUE}`),
  },
  {
    name: 'deliveries_are_finished',
    says: 'Every delivery to an active source is read within a day of when it may be.',
    // One kept while its source was paused counts from when the source was
    // resumed, which is no earlier than the connection's last change.
    find: query(sql`select e.id from inbound_events e join connections c on c.id = e.connection_id
      where e.status = 'received' and c.status = 'active'
        and greatest(e.received_at, e.next_attempt_at,
          case when e.error = ${STOPPED_DELIVERY} then c.updated_at end) < now() - ${OVERDUE}`),
  },
  {
    name: 'erased_people_stay_erased',
    says: 'No facts, labels or field values are kept about somebody who was erased.',
    // Not notes: one about two other people stays where it is (ADR 0016).
    find: query(sql`with erased as (
        select distinct (subjects->>'memberId')::uuid as id from audit_events
        where action = 'member.redacted' and subjects->>'memberId' is not null)
      select e.id from erased e where
        exists (select 1 from identities i join observations o on o.identity_id = i.id
          where i.member_id = e.id and o.value is not null)
        or exists (select 1 from member_custom_values v where v.member_id = e.id and v.value is not null)
        or exists (select 1 from member_tags t where t.member_id = e.id)`),
  },
];

export const DATA_CHECK_RULES: readonly string[] = RULES.map((rule) => rule.name);

class OutOfTime extends Error {}

/** `statement_timeout`, or the rule's own budget. */
const ranOut = (error: unknown): boolean => {
  for (let at = error; at instanceof Error; at = at.cause)
    if (at instanceof OutOfTime || (at as { code?: unknown }).code === '57014') return true;
  return false;
};

/** What an earlier pass found, by rule. Null: that rule did not finish. */
export type DataCheckEarlier = Readonly<Record<string, readonly string[] | null>>;

/** One pass over every rule, each in a transaction of its own. */
export async function checkData(
  db: Pick<TenantDb, 'tenant'>,
  workspaceId: string,
  earlier?: DataCheckEarlier,
): Promise<DataCheckFinding[]> {
  const out: DataCheckFinding[] = [];
  for (const { name, says, find } of RULES) {
    const first = earlier?.[name];
    if (earlier && (first === undefined || first?.length === 0)) {
      out.push({ rule: name, says, broken: 0, ids: [] });
      continue;
    }
    const until = Date.now() + DATA_CHECK_RULE_SECONDS * 1_000;
    const inTime = () => {
      if (Date.now() > until) throw new OutOfTime();
    };
    try {
      const ids = await db.tenant(workspaceId, async (tx) => {
        await tx.execute(sql`set transaction read only`);
        await tx.execute(sql.raw(`set local statement_timeout = '${DATA_CHECK_RULE_SECONDS}s'`));
        return find(tx, first ?? undefined, inTime);
      });
      // Found once only, by a rule that did not finish before: nothing confirms it.
      if (ids === null || (first === null && ids.length))
        out.push({ rule: name, says, broken: null, ids: [] });
      else out.push({ rule: name, says, broken: ids.length, ids });
    } catch (error) {
      if (!ranOut(error)) throw error;
      out.push({ rule: name, says, broken: null, ids: [] });
    }
  }
  return out;
}
