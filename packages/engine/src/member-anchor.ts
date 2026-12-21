import { membershipRecord, schema, type TenantTx } from '@ocmgr/db';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { chunk } from './chunk.js';
import { erasedIdentityGuard, notErasedIdentitySql } from './erasedGuard.js';
import { MergeMembersInputError } from './errors.js';

const { members, identities, auditEvents, links } = schema;
const aAccount = alias(identities, 'anchor_a');
const bAccount = alias(identities, 'anchor_b');

export class UnrecoverableMemberReferenceError extends MergeMembersInputError {
  constructor(memberId: string) {
    super(
      `This member was split or erased and its original account cannot be recovered: ${memberId}. Search for the current member instead.`,
    );
  }
}

export class MemberWithoutAccountsError extends MergeMembersInputError {
  constructor(memberId: string) {
    super(`member ${memberId} has no accounts to link; there is nothing to merge`);
  }
}

/** Called under the workspace lock. An alias keeps the account it named before
 * it lost, never the first account of the member it now redirects to. Existing
 * links and audit rows are immutable. An active id can change holders on undo
 * (ADR 0016); refresh its representative if that account has moved away. */
export async function memberAnchor(
  tx: TenantTx,
  memberId: string,
  persist = true,
  unavailable: 'throw' | 'omit' = 'throw',
): Promise<string> {
  const [member] = await tx.select().from(members).where(eq(members.id, memberId));
  if (member === undefined) throw new MergeMembersInputError(`unknown member ${memberId}`);
  if (member.anchorIdentityId !== null) {
    const [account] = await tx
      .select({ memberId: identities.memberId, live: notErasedIdentitySql(sql`${identities.id}`) })
      .from(identities)
      .where(eq(identities.id, member.anchorIdentityId));
    if (account === undefined) {
      if (persist || unavailable === 'throw')
        throw new MergeMembersInputError('a member anchor has no account');
      member.anchorIdentityId = null;
    } else if (member.status === 'active' && account.memberId === member.id && account.live)
      return member.anchorIdentityId;
  }

  let anchor: string | undefined;
  // Recover an active representative from its merge history, or an alias's
  // from the merge it lost. Without a moved list, history cannot establish it.
  // Read endpoints and their current owners with the history: a stale active
  // representative can otherwise cost two queries per unsuitable old merge.
  const history = await tx
    .select({
      action: auditEvents.action,
      subjects: auditEvents.subjects,
      at: auditEvents.createdAt,
      a: aAccount.id,
      aMember: aAccount.memberId,
      aLive: notErasedIdentitySql(sql`${aAccount.id}`),
      b: bAccount.id,
      bMember: bAccount.memberId,
      bLive: notErasedIdentitySql(sql`${bAccount.id}`),
    })
    .from(auditEvents)
    .leftJoin(links, eq(links.id, sql`(${auditEvents.subjects}->>'linkId')::uuid`))
    .leftJoin(aAccount, eq(aAccount.id, links.aIdentityId))
    .leftJoin(bAccount, eq(bAccount.id, links.bIdentityId))
    .where(
      or(
        and(
          eq(auditEvents.action, 'member.merged'),
          sql`(${auditEvents.subjects}->>'loser' = ${member.id} or ${auditEvents.subjects}->>'survivor' = ${member.id})`,
        ),
        and(
          eq(auditEvents.action, 'cache.rebuilt'),
          sql`${auditEvents.subjects} @> ${JSON.stringify({ tombstoned: [member.id] })}::jsonb`,
        ),
      ),
    )
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
  for (const { action, subjects, at, a, aMember, aLive, b, bMember, bLive } of history) {
    if (action === 'cache.rebuilt') {
      if (member.status !== 'tombstone') continue;
      anchor = await rebuiltAnchor(tx, member.id, member.anchorIdentityId, subjects, at);
      if (anchor !== undefined) break;
      continue;
    }
    const row = subjects as { linkId?: string; loser?: string; moved?: string[] };
    if (typeof row.linkId !== 'string' || !Array.isArray(row.moved)) continue;
    if (member.status === 'tombstone') {
      // An activity-driven split may have moved the cached representative
      // away before an automatic merge tombstoned this id. Only the merge
      // that made it an alias establishes which accounts that alias names.
      if (row.loser !== member.id) continue;
      if (member.anchorIdentityId !== null && row.moved.includes(member.anchorIdentityId)) {
        if (persist) await erasedIdentityGuard(tx, [member.anchorIdentityId]);
        return member.anchorIdentityId;
      }
    }
    const endpoint = [
      { id: a, memberId: aMember, live: aLive },
      { id: b, memberId: bMember, live: bLive },
    ].find(
      ({ id, live }) =>
        id !== null &&
        (member.status === 'tombstone' || live) &&
        (row.moved ?? []).includes(id) === (row.loser === member.id),
    );
    if (
      endpoint !== undefined &&
      (member.status === 'tombstone' || endpoint.memberId === member.id)
    ) {
      anchor = endpoint.id as string;
      break;
    }
  }
  if (anchor === undefined && member.status === 'active') {
    const [account] = await tx
      .select({ id: identities.id })
      .from(identities)
      .where(and(eq(identities.memberId, member.id), notErasedIdentitySql(sql`${identities.id}`)))
      .orderBy(identities.firstSeen, identities.id)
      .limit(1);
    anchor = account?.id;
    if (anchor === undefined && persist) {
      // An account may still exist but be ineligible after erasure. Only
      // report an empty member when there are no accounts at all.
      const [retained] = await tx
        .select({ id: identities.id })
        .from(identities)
        .where(eq(identities.memberId, member.id))
        .limit(1);
      if (!retained) throw new MemberWithoutAccountsError(member.id);
    }
  }
  if (anchor === undefined) {
    if (!persist) throw new UnrecoverableMemberReferenceError(member.id);
    throw new MergeMembersInputError(
      `member ${member.id} has no recoverable account to link; name a current member instead`,
    );
  }
  // An old alias names its historical account. Do not substitute an unrelated
  // live account on its current holder when that representative was erased.
  if (persist && member.status === 'tombstone') await erasedIdentityGuard(tx, [anchor]);
  if (persist)
    await tx.update(members).set({ anchorIdentityId: anchor }).where(eq(members.id, member.id));
  return anchor;
}

/** Decisions archives retain links, but not members or merge audits. A rebuild
 * establishes the accounts an alias lost; link evidence can distinguish its
 * named representative when more than one account moved. Neither a redirect
 * alone nor an unvalidated evidence array establishes that ownership. */
async function rebuiltAnchor(
  tx: TenantTx,
  memberId: string,
  cached: string | null,
  subjects: unknown,
  at: Date,
): Promise<string | undefined> {
  const record = membershipRecord('cache.rebuilt', subjects);
  if (!record.died.includes(memberId)) return undefined;
  const moved = new Set(
    record.moves.filter((m) => m.from === memberId && m.to !== memberId).map((m) => m.identity),
  );
  if (moved.size === 0) return undefined;
  const retained = await tx
    .select({ a: links.aIdentityId, b: links.bIdentityId, evidence: links.evidence })
    .from(links)
    .where(
      and(
        sql`${links.evidence} @> ${JSON.stringify({ members: [memberId] })}::jsonb`,
        lte(links.createdAt, at),
      ),
    );
  const candidates = new Set<string>();
  for (const edge of retained) {
    const evidence = edge.evidence as { members?: unknown; representatives?: unknown };
    const named = evidence.members;
    const representatives = evidence.representatives;
    if (
      !Array.isArray(named) ||
      named.length !== 2 ||
      named[0] === named[1] ||
      !Array.isArray(representatives) ||
      representatives.length !== 2 ||
      representatives[0] === representatives[1] ||
      !representatives.every((id) => id === edge.a || id === edge.b)
    )
      continue;
    const index = named.indexOf(memberId);
    if (index !== -1 && moved.has(representatives[index])) candidates.add(representatives[index]);
  }
  // A retained cache is useful only when reconstruction proves it moved off
  // this id. With no such cache or evidence, a singleton is unambiguous.
  if (cached !== null && moved.has(cached)) candidates.add(cached);
  if (candidates.size === 0 && moved.size === 1) candidates.add([...moved][0] as string);
  if (candidates.size !== 1) return undefined;
  const [account] = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(eq(identities.id, [...candidates][0] as string));
  return account?.id;
}

/** Pin the representative of pre-upgrade members before a split can move it. */
export async function ensureSplitAnchors(tx: TenantTx, ids: readonly string[]) {
  for (const slice of chunk(ids)) {
    const missing = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(inArray(members.id, slice), isNull(members.anchorIdentityId)));
    for (const member of missing) await memberAnchor(tx, member.id);
  }
}
