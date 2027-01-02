import {
  erasureSubjects,
  inSet,
  membershipRecord,
  schema,
  type TenantTx,
  withFreshPlan,
} from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { MemberNotFoundError } from './errors.js';
import { memberAnchor, UnrecoverableMemberReferenceError } from './member-anchor.js';

const { members, identities } = schema;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Follow the original account of a merged reference to its current member.
 *
 * The chain is walked, not read once: a merge of a merged member leaves a
 * two-step chain, and the check constraint that every tombstone has a target
 * plus the no-self-reference constraint prevent direct loops. Longer cycles
 * are detected explicitly without rejecting a legitimate long merge history.
 */
export async function resolveMemberId(tx: TenantTx, memberId: string): Promise<string> {
  const resolved = await resolveMemberIds(tx, [memberId]);
  const id = resolved.get(memberId);
  if (id === undefined) throw new MemberNotFoundError(memberId);
  return id;
}

/**
 * Active ids are read in batches. A tombstone's historical representative is
 * recovered from immutable merge evidence, so a later split cannot silently
 * redirect the old reference to the other person. Recovery writes nothing.
 *
 * Returns requested id → surviving id. Throws `MemberNotFoundError` naming the
 * first id in the batch that does not exist, which is what the single-id
 * wrapper promises. Stored references can instead omit missing or ambiguous ids.
 */
export async function resolveMemberIds(
  tx: TenantTx,
  memberIds: readonly string[],
  unavailable: 'throw' | 'omit' = 'throw',
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  type MemberRow = { id: string; status: string; mergedInto: string | null };
  // Discover each row once, a hop at a time. Shared tails and references that
  // begin partway down another chain must not be mistaken for cycles.
  const rows = new Map<string, MemberRow | undefined>();
  const resolved = new Map<string, string>();
  let divided: boolean | undefined;
  let pending = new Set(memberIds.map((id) => id.toLowerCase()));
  while (pending.size > 0) {
    const probes = [...pending];
    for (const id of probes) rows.set(id, undefined);
    const found = await tx
      .select({ id: members.id, status: members.status, mergedInto: members.mergedInto })
      .from(members)
      .where(inSet(members.id, probes, 'uuid'));
    const aliases = found.filter((r) => r.status === 'tombstone').map((r) => r.id);
    if (aliases.length) {
      // Prove the anchor and read its active holder in one snapshot. Following
      // the holder again could follow a merge made after the account left it.
      // There is a workspace index for merges, no index by loser. Keep the
      // array visible to the planner so a large ANY can use a hash lookup.
      // Only the first loss can shortcut memberAnchor's chronological walk.
      // Cast its id here: beside the row policy, a cast in the lookup would
      // stop it using the primary key and read every merged person per id.
      const proven = await tx.execute<{ id: string; holder: string }>(
        withFreshPlan(sql`
        with losses as materialized (
          select distinct on (a.subjects->>'loser')
            (a.subjects->>'loser')::uuid as id, a.subjects->'moved' as moved from audit_events a
          where a.action = 'member.merged'
            and a.subjects->>'loser' = any(${sql.param(aliases)}::text[])
            and jsonb_typeof(a.subjects->'linkId') = 'string'
            and jsonb_typeof(a.subjects->'moved') = 'array'
          order by a.subjects->>'loser', a.created_at, a.id
        )
        select l.id, anchor.holder from losses l
        cross join lateral (
          select i.member_id as holder from members m
          join identities i on i.id = m.anchor_identity_id
          join members h on h.id = i.member_id and h.status = 'active'
          where m.id = l.id and m.status = 'tombstone' and l.moved ? m.anchor_identity_id::text
          offset 0
        ) anchor`),
      );
      for (const { id, holder } of proven.rows) resolved.set(id, holder);
    }
    // Only legacy or rebuilt anchors still need the history walk. A stored
    // reference can use its redirect if nothing has ever divided the graph.
    if (
      unavailable === 'omit' &&
      divided === undefined &&
      aliases.some((id) => !resolved.has(id))
    ) {
      divided =
        (
          await tx.execute(sql`select 1 from audit_events
        where action in ('member.split','identity.split','cache.rebuilt') limit 1`)
        ).rows.length > 0;
    }
    for (const row of found) {
      if (resolved.has(row.id)) continue;
      if (row.status === 'tombstone' && divided !== false) {
        // A redirect remembers the merge, but its anchor remembers the person.
        // Recover legacy anchors from immutable merge history without writing on reads.
        try {
          const anchor = await memberAnchor(tx, row.id, false, unavailable);
          const [account] = await tx
            .select({ memberId: identities.memberId, status: members.status })
            .from(identities)
            .leftJoin(members, eq(members.id, identities.memberId))
            .where(eq(identities.id, anchor));
          // The same snapshot rule applies to a recovered account. Leave a
          // broken redirect to the usual missing-member and cycle checks.
          if (account?.status === 'active') {
            resolved.set(row.id, account.memberId);
            continue;
          }
          if (account) row.mergedInto = account.memberId;
        } catch (error) {
          if (!(error instanceof UnrecoverableMemberReferenceError)) throw error;
          // Older imports may retain only the redirect. It is still safe
          // until a split (or reconstruction) makes its original side unknown.
          const [history] = (
            await tx.execute<{ changed: boolean }>(sql`
              with recursive chain(id) as (
                select ${row.id}::uuid union
                select m.merged_into from members m join chain c on m.id = c.id
                  where m.merged_into is not null
              ) select exists(select 1 from audit_events a where
                (a.action = 'cache.rebuilt' and (
                  ${unavailable === 'throw'} or jsonb_typeof(a.subjects->'moves') is distinct from 'array'
                  or exists (select 1 from jsonb_array_elements(a.subjects->'moves') move
                    where move->>'from' in (select id::text from chain)))) or
                (a.action in ('member.split', 'identity.split') and
                  a.subjects->>'from' in (select id::text from chain))) as changed
            `)
          ).rows;
          if (history?.changed) {
            if (unavailable === 'omit') continue;
            throw error;
          }
        }
      }
      rows.set(row.id, row);
    }
    const next = new Set<string>();
    for (const id of probes) {
      const row = rows.get(id);
      if (row && row.status !== 'active' && row.mergedInto !== null && !rows.has(row.mergedInto))
        next.add(row.mergedInto);
    }
    pending = next;
  }

  // Resolve the discovered graph locally, compressing successful paths. The
  // cycle set belongs to this path only; a previously resolved tail is safe.
  originals: for (const original of memberIds) {
    let id = original.toLowerCase();
    const path = new Set<string>();
    while (!resolved.has(id)) {
      if (path.has(id)) throw new Error(`merged_into chain from ${original} did not terminate`);
      path.add(id);
      const row = rows.get(id);
      if (row === undefined) {
        if (unavailable === 'omit') continue originals;
        throw new MemberNotFoundError(original);
      }
      if (row.status === 'active' || row.mergedInto === null) {
        resolved.set(id, row.id);
        break;
      }
      id = row.mergedInto;
    }
    const survivor = resolved.get(id) as string;
    for (const visited of path) resolved.set(visited, survivor);
    out.set(original, survivor);
  }
  return out;
}

/** Claims arrive newest first. Only resolve ids still inside the cooldown window. */
export async function latestMemberClaim<T extends { memberId: string | null }>(
  tx: TenantTx,
  member: string,
  claims: readonly T[],
): Promise<T | undefined> {
  const ids = new Set<string>();
  for (const { memberId } of claims) {
    if (memberId === member) break;
    if (memberId && UUID.test(memberId)) ids.add(memberId);
  }
  const holders = await resolveMemberIds(tx, [...ids], 'omit');
  return claims.find(
    ({ memberId }) => memberId === member || (memberId && holders.get(memberId) === member),
  );
}

/** Every stored member id that resolves to this holder today. */
export async function memberAliasIds(tx: TenantTx, memberId: string): Promise<string[]> {
  const member = await resolveMemberId(tx, memberId);
  const changes = (
    await tx.execute<{ action: string; subjects: unknown; created_at: Date }>(sql`
      select action, subjects, created_at from audit_events
      where action in ('member.split', 'identity.split', 'cache.rebuilt')`)
  ).rows;
  const reverse = new Map<string, Set<string>>();
  const sources = new Set<string>();
  const move = (from: string, to: string) => {
    const source = from.toLowerCase();
    const target = to.toLowerCase();
    if (!UUID.test(source) || !UUID.test(target)) return;
    sources.add(source);
    const prior = reverse.get(target) ?? new Set<string>();
    prior.add(source);
    reverse.set(target, prior);
  };
  const legacySplits = new Map<number, string[]>();
  const repointed = new Set<string>();
  let legacyRebuild = false;
  for (const row of changes) {
    const { moves, legacy } = membershipRecord(row.action, row.subjects);
    if (row.action !== 'cache.rebuilt') {
      const from = (row.subjects as { from?: unknown } | null)?.from;
      if (typeof from === 'string' && UUID.test(from)) sources.add(from);
    }
    for (const m of moves) move(m.from, m.to);
    if (legacy?.kind === 'split') {
      for (const to of legacy.to) move(legacy.from, to);
    } else if (legacy?.kind === 'identity-split') {
      move(legacy.from, legacy.to);
      const at = new Date(row.created_at).getTime();
      const from = legacySplits.get(at) ?? [];
      from.push(legacy.from);
      legacySplits.set(at, from);
    } else if (legacy?.kind === 'rebuild') {
      legacyRebuild = true;
      for (const id of legacy.repointed) if (UUID.test(id)) repointed.add(id);
    }
  }
  // A legacy identity split also made every member created at its instant.
  if (legacySplits.size) {
    const times = [...legacySplits.keys()].map((at) => new Date(at).toISOString());
    const created = await tx.execute<{ id: string; created_at: Date }>(sql`
      select id, created_at from members
      where date_trunc('milliseconds', created_at) = any(${sql.param(times)}::timestamptz[])`);
    for (const row of created.rows)
      for (const from of legacySplits.get(new Date(row.created_at).getTime()) ?? [])
        move(from, row.id);
  }
  const candidates = new Set([member]);
  if (repointed.size) {
    // A legacy repair omits the previous owner. The history walk still knows
    // which tombstones died holding the repointed accounts now on this member.
    const accounts = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(and(eq(identities.memberId, member), inSet(identities.id, [...repointed], 'uuid')));
    if (accounts.length) {
      const history = await erasureSubjects(tx, [member], { accounts: accounts.map((a) => a.id) });
      for (const id of history.whole) candidates.add(id);
    }
  }

  // Accounts can leave a redirect chain only at a split or rebuild source.
  const certain = new Set([member]);
  let pending = [...candidates];
  while (pending.length) {
    const family = await tx.execute<{ id: string; certain: boolean }>(sql`
      with recursive family(id, certain) as (
        select id, id = ${member}::uuid and ${!legacyRebuild && !sources.has(member)}
          from unnest(${sql.param(pending)}::uuid[]) as seeds(id)
        union
        select m.id, f.certain and m.id not in (select unnest(${sql.param([...sources])}::uuid[]))
          from members m join family f on m.merged_into = f.id
        ) select * from family`);
    // Only the first round starts on the holder's raw redirect chain.
    sources.clear();
    const queue = [];
    for (const row of family.rows) {
      candidates.add(row.id);
      if (row.certain) certain.add(row.id);
      queue.push(row.id);
    }
    pending = [];
    for (const id of queue) {
      for (const source of reverse.get(id) ?? []) {
        if (candidates.has(source)) continue;
        candidates.add(source);
        queue.push(source);
        pending.push(source);
      }
    }
  }
  const uncertain = [...candidates].filter((id) => !certain.has(id));
  const holders = await resolveMemberIds(tx, uncertain, 'omit');
  return [...certain, ...uncertain.filter((id) => holders.get(id) === member)];
}
