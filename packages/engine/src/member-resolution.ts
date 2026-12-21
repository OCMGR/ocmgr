import { membershipRecord, schema, type TenantTx } from '@ocmgr/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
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
  let divided: boolean | undefined;
  let pending = new Set(memberIds.map((id) => id.toLowerCase()));
  while (pending.size > 0) {
    const probes = [...pending];
    for (const slice of chunk(probes)) {
      for (const id of slice) rows.set(id, undefined);
      const found = await tx
        .select({ id: members.id, status: members.status, mergedInto: members.mergedInto })
        .from(members)
        .where(inArray(members.id, slice));
      // Until the first split or rebuild, redirects alone identify the holder.
      // Avoid recovering an anchor per alias in a batch of stored receipts.
      if (
        unavailable === 'omit' &&
        divided === undefined &&
        found.some((r) => r.status === 'tombstone')
      ) {
        divided =
          (
            await tx.execute(sql`select 1 from audit_events
          where action in ('member.split','identity.split','cache.rebuilt') limit 1`)
          ).rows.length > 0;
      }
      for (const row of found) {
        if (row.status === 'tombstone' && divided !== false) {
          // A redirect remembers the merge, but its anchor remembers the person.
          // Recover legacy anchors from immutable merge history without writing on reads.
          try {
            const anchor = await memberAnchor(tx, row.id, false);
            const [account] = await tx
              .select({ memberId: identities.memberId })
              .from(identities)
              .where(eq(identities.id, anchor));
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
                a.action = 'cache.rebuilt' or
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
  const resolved = new Map<string, string>();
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

/**
 * Every stored member id that resolves to `memberId` today: the member itself,
 * the tombstones merged into it, and, after a split, the tombstones whose
 * original account it now holds. Callers filter stored references with
 * `= any(...)` over this set, so a member-filtered list stays on its member
 * index rather than resolving every row it reads.
 *
 * Candidates are the members whose `merged_into` chains lead to the member, or
 * to a member a recorded split or cache rebuild moved accounts from onto it
 * (those rows are rare and read whole through their partial index). Without
 * any such row a redirect alone names the holder, so the candidates are the
 * answer; otherwise each is resolved, as a stored reference is, and kept only
 * if it lands on this member.
 */
export async function memberAliasIds(tx: TenantTx, memberId: string): Promise<string[]> {
  const member = await resolveMemberId(tx, memberId);
  const changes = (
    await tx.execute<{ action: string; subjects: unknown }>(sql`
      select action, subjects from audit_events
      where action in ('member.split', 'identity.split', 'cache.rebuilt')`)
  ).rows;
  const seeds = new Set([member]);
  if (changes.length > 0) {
    // A split can move an account off a member that itself received it in an
    // earlier split, so follow the moves back until no new source appears.
    const records = changes.map((row) => membershipRecord(row.action, row.subjects));
    let grew = true;
    while (grew) {
      grew = false;
      for (const record of records) {
        const sources = [
          ...record.moves.filter((m) => seeds.has(m.to)).map((m) => m.from),
          ...(record.legacy?.kind === 'split' && record.legacy.to.some((to) => seeds.has(to))
            ? [record.legacy.from]
            : []),
          ...(record.legacy?.kind === 'identity-split' && seeds.has(record.legacy.to)
            ? [record.legacy.from]
            : []),
          // A legacy rebuild does not say where accounts went. The members it
          // tombstoned are candidates only, and resolution decides.
          ...(record.legacy?.kind === 'rebuild' ? record.died : []),
        ];
        for (const source of sources) {
          const id = source.toLowerCase();
          if (UUID.test(id) && !seeds.has(id)) {
            seeds.add(id);
            grew = true;
          }
        }
      }
    }
  }
  const family = (
    await tx.execute<{ id: string }>(sql`
      with recursive family(id) as (
        select value::uuid from jsonb_array_elements_text(${JSON.stringify([...seeds])}::jsonb)
        union select m.id from members m join family f on m.merged_into = f.id
      ) select id::text as id from family`)
  ).rows.map((row) => row.id);
  if (changes.length === 0) return family;
  const holders = await resolveMemberIds(tx, family, 'omit');
  return family.filter((id) => holders.get(id) === member);
}
