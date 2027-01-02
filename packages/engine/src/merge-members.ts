/**
 * "These two are one person": a manual, pinned link (ADR 0036, decision 8).
 *
 * The review queue decides the pairs the matcher found. This is the other
 * half — a person who knows two members are the same human, whether or not
 * the matcher ever proposed them — and it is written through the same engine
 * path a review decision uses (`writeMergeLink`, the link-writing half of
 * `resolveReviewItem`), so what it leaves behind is what a decision leaves:
 * one link row with an actor, the `link.added` / `member.merged` audit rows,
 * `member.merged` on the event log, the golden record rebuilt.
 *
 * What makes it manual rather than a review decision:
 *
 * - **`method: 'manual'`, `pinned: true`, confidence 1.** Pinned, because it
 *   is somebody's explicit statement: the matcher and every system or import
 *   actor are refused by the database when they try to remove it, and undoing
 *   it is `unmerge_link` with the `admin` scope and a reason — which, as every
 *   undo does, records that the pair are not the same people.
 * - **An optional reason.** When supplied, it is stored on the link and audit row.
 * - **A "not the same" is not overruled by accident.** When any identity of
 *   one member is asserted apart from any identity of the other, the call is
 *   refused naming the assertion. `override_assertion` revokes exactly those
 *   rows — revoking is setting `revoked_at`, so the history still shows the
 *   assertion and who lifted it — with the same reason, and then links.
 * - **No account cap.** Explicit human decisions are not automatic matches.
 *   A dry run still reports the count against the matcher's cap, because
 *   past it the matcher sends any further match for that member to review.
 * - **A dry run says what the real call would do**. It runs the
 *   same path in a savepoint that is always rolled back, and where the real
 *   call would refuse — a standing "not the same", an erased member, a member
 *   with no accounts — it reports the refusal instead of throwing it, with
 *   every standing "not the same" (who, when, why). The web asks before Merge
 *   is pressed, so the earlier decision is on screen before the override is.
 *
 * ADR 0008 is untouched by construction: nothing here links automatically,
 * no observation is written or marked verified, and the matcher never reads a
 * manual link as evidence for another pair. Nothing is destructive: it is one
 * link, and it is listed in History with everything else.
 */
import { type Actor, DEFAULT_SCORING } from '@ocmgr/core';
import { clockNow, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { accountCountSql } from './carriers.js';
import { erasedGuard } from './erasedGuard.js';
import { MemberErasedError, MergeMembersConflictError, MergeMembersInputError } from './errors.js';
import { MemberWithoutAccountsError, memberAnchor } from './member-anchor.js';
import { resolveMemberId } from './member-resolution.js';
import { notSameSentence } from './not-same-words.js';
import { reviewSavepoint, writeMergeLink } from './review-decide.js';

const { auditEvents, identities, negativeAssertions } = schema;

export { MergeMembersConflictError, MergeMembersInputError } from './errors.js';

export interface MergeMembersInput {
  memberId: string;
  otherMemberId: string;
  /** Why they are one person. Optional; when supplied, stored on the link and audit row. */
  reason?: string;
  /** Lift a standing "not the same" between the two, recording any supplied reason. */
  overrideAssertion?: boolean;
  /** Write nothing: report what the real call would do, or why it would be refused. */
  dryRun?: boolean;
  actor?: Actor;
  now?: Date;
}

/** One standing "not the same" between the two members, as a dry run reports it. */
export interface NotSameView {
  groupId: string;
  byType: string;
  byId?: string;
  at: string;
  reason?: string;
}

export type MergeRefusalReason = 'not_same' | 'erased' | 'no_accounts';

export interface MergeMembersPreview {
  /** The real call, with the same arguments, would write the link. */
  wouldMerge: boolean;
  /** Why the real call would be refused; absent when it would not be. */
  refusal?: { reason: MergeRefusalReason; message: string; hint: string };
  /** Standing "not the same" decisions between the two, newest first. */
  notSame: NotSameView[];
  /** Accounts on each side and together, against the matcher's own cap. */
  accounts?: { before: [number, number]; after: number; matcherCap: number };
}

export interface MergeMembersResult {
  /** The member that holds both now. */
  memberId: string;
  /** The two members as the caller named them, after following earlier merges. */
  merged: [string, string];
  /** The pinned manual link; absent when the two were already one member. */
  linkId?: string;
  method: 'manual';
  pinned: true;
  /** True when they were already one member and nothing was written. */
  alreadyMerged: boolean;
  /** "Not the same" rows this call revoked, with `override_assertion`. */
  assertionsRevoked: number;
  auditIds: string[];
  profilesRebuilt: number;
  /** Set on a dry run: nothing was written. */
  dryRun?: true;
  preview?: MergeMembersPreview;
}

/** What a dry run learns on the way through, kept when the path refuses. */
interface PreviewFacts {
  merged: [string, string];
  notSame: NotSameView[];
  accounts?: MergeMembersPreview['accounts'];
}

async function accountCounts(tx: TenantTx, memberIds: string[]): Promise<Map<string, number>> {
  const rows = await tx.execute<{ member_id: string; n: number }>(sql`
    select i.member_id, ${accountCountSql(sql`i`)} as n
    from ${identities} i
    where i.member_id = any(${sql.param(memberIds)}::uuid[])
    group by i.member_id`);
  return new Map(rows.rows.map((r) => [r.member_id, Number(r.n)]));
}

async function identitiesOf(tx: TenantTx, memberId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(eq(identities.memberId, memberId))
    .orderBy(identities.firstSeen, identities.id);
  return rows.map((r) => r.id);
}

export async function mergeMembers(
  tx: TenantTx,
  input: MergeMembersInput,
): Promise<MergeMembersResult> {
  if (input.memberId.toLowerCase() === input.otherMemberId.toLowerCase()) {
    throw new MergeMembersInputError(
      'member_id and other_member_id are the same member: name the other account to merge with this one',
    );
  }
  if (input.dryRun !== true) return mergeOnce(tx, input);
  // NOT_FOUND stays an error on a dry run: it is a wrong id, not a refusal.
  const facts: PreviewFacts = {
    merged: [
      await resolveMemberId(tx, input.memberId.toLowerCase()),
      await resolveMemberId(tx, input.otherMemberId.toLowerCase()),
    ],
    notSame: [],
  };
  try {
    const result = await reviewSavepoint(tx, true, (nested) => mergeOnce(nested, input, facts));
    const { linkId: _rolledBack, ...rest } = result;
    return {
      ...rest,
      auditIds: [],
      dryRun: true,
      preview: {
        wouldMerge: !result.alreadyMerged,
        notSame: facts.notSame,
        ...(facts.accounts === undefined ? {} : { accounts: facts.accounts }),
      },
    };
  } catch (error) {
    const reason =
      error instanceof MemberErasedError
        ? 'erased'
        : error instanceof MemberWithoutAccountsError
          ? 'no_accounts'
          : error instanceof MergeMembersConflictError
            ? 'not_same'
            : undefined;
    if (reason === undefined) throw error;
    const hint =
      error instanceof MergeMembersConflictError
        ? error.hint
        : 'Merge members that each hold at least one account.';
    return {
      memberId: facts.merged[0],
      merged: facts.merged,
      method: 'manual',
      pinned: true,
      alreadyMerged: false,
      assertionsRevoked: 0,
      auditIds: [],
      profilesRebuilt: 0,
      dryRun: true,
      preview: {
        wouldMerge: false,
        refusal: { reason, message: (error as Error).message, hint },
        notSame: facts.notSame,
        ...(facts.accounts === undefined ? {} : { accounts: facts.accounts }),
      },
    };
  }
}

async function mergeOnce(
  tx: TenantTx,
  input: MergeMembersInput,
  facts?: PreviewFacts,
): Promise<MergeMembersResult> {
  const reason = input.reason?.trim() || null;
  await lockWorkspace(tx, 'exclusive', 'members.merge');
  const actor: Actor = input.actor ?? { type: 'user' };
  const now = input.now ?? (await clockNow(tx));
  const named = [input.memberId.toLowerCase(), input.otherMemberId.toLowerCase()] as const;
  // Validate both ids through the tenant-scoped resolver before looking up
  // anchors, retaining NOT_FOUND and erasure behavior on every surface.
  await resolveMemberId(tx, named[0]);
  await resolveMemberId(tx, named[1]);
  await erasedGuard(tx, [...named]);
  const aIdentity = await memberAnchor(tx, named[0]);
  const bIdentity = await memberAnchor(tx, named[1]);
  const holders = await tx
    .select({ id: identities.id, memberId: identities.memberId })
    .from(identities)
    .where(inArray(identities.id, [aIdentity, bIdentity]));
  const a = holders.find((i) => i.id === aIdentity)?.memberId;
  const b = holders.find((i) => i.id === bIdentity)?.memberId;
  if (a === undefined || b === undefined)
    throw new MergeMembersInputError('a member anchor has no account');
  // An alias can live on a split-off member. Pin that holder too.
  await memberAnchor(tx, a);
  await memberAnchor(tx, b);
  /*
   * An erased member is not somebody to merge anybody into, or out of. Their
   * accounts survive erasure as ids with nothing behind them (ADR 0016), and a
   * link would attach a live person to a member every sink has been told to
   * forget — or announce the erased id again in `member.merged`. Enrichment
   * refuses an erased member for the same reason (`wasErased`).
   */
  await erasedGuard(tx, [a, b]);
  const base = {
    method: 'manual' as const,
    pinned: true as const,
    merged: [a, b] as [string, string],
  };
  if (facts !== undefined) {
    facts.merged = [a, b];
    const counts = await accountCounts(tx, [...new Set([a, b])]);
    const [na, nb] = [counts.get(a) ?? 0, counts.get(b) ?? 0];
    facts.accounts = {
      before: [na, nb],
      after: a === b ? na : na + nb,
      matcherCap: DEFAULT_SCORING.maxClusterSize,
    };
  }
  /*
   * Already one member: an idempotent no-op, deliberately. One id
   * was merged into the other — by the matcher, by a person, or by this very
   * call the first time it was sent — so what the caller asked for is already
   * true. Writing nothing and saying `alreadyMerged` lets a retry whose answer
   * was lost succeed, where a CONFLICT would tell it a merge that happened had
   * failed. It pins nothing either: the link already joining them keeps
   * whatever it was. Naming the same id twice is refused above; that is a
   * mistake, and this is not.
   */
  if (a === b) {
    return {
      ...base,
      memberId: a,
      alreadyMerged: true,
      assertionsRevoked: 0,
      auditIds: [],
      profilesRebuilt: 0,
    };
  }
  const aIds = await identitiesOf(tx, a);
  const bIds = await identitiesOf(tx, b);
  if (aIds.length === 0 || bIds.length === 0)
    throw new MemberWithoutAccountsError(aIds.length === 0 ? a : b);

  // Keep identity sets packed so large manual merges cannot exhaust PostgreSQL binds.
  const standing = await tx
    .select({
      id: negativeAssertions.id,
      groupId: negativeAssertions.groupId,
      authorType: negativeAssertions.authorType,
      authorId: negativeAssertions.authorId,
      reason: negativeAssertions.reason,
      createdAt: negativeAssertions.createdAt,
    })
    .from(negativeAssertions)
    .where(
      and(
        isNull(negativeAssertions.revokedAt),
        or(
          and(
            sql`${negativeAssertions.aIdentityId} = any(${sql.param(aIds)}::uuid[])`,
            sql`${negativeAssertions.bIdentityId} = any(${sql.param(bIds)}::uuid[])`,
          ),
          and(
            sql`${negativeAssertions.aIdentityId} = any(${sql.param(bIds)}::uuid[])`,
            sql`${negativeAssertions.bIdentityId} = any(${sql.param(aIds)}::uuid[])`,
          ),
        ),
      ),
    );
  const auditIds: string[] = [];
  if (facts !== undefined) {
    // One line per decision (group), newest first: a group is one "not the same".
    const byGroup = new Map<string, NotSameView>();
    for (const row of [...standing].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime()))
      if (!byGroup.has(row.groupId))
        byGroup.set(row.groupId, {
          groupId: row.groupId,
          byType: row.authorType,
          ...(row.authorId === null ? {} : { byId: row.authorId }),
          at: row.createdAt.toISOString(),
          ...(row.reason?.trim() ? { reason: row.reason.trim() } : {}),
        });
    facts.notSame = [...byGroup.values()];
  }
  if (standing.length > 0) {
    const groups = [...new Set(standing.map((r) => r.groupId))];
    if (input.overrideAssertion !== true) {
      throw new MergeMembersConflictError(
        notSameSentence(standing),
        'If that was wrong, pass override_assertion: true (--override-assertion): the assertion is revoked, not deleted, and the history keeps both.',
        { negativeGroupIds: groups },
      );
    }
    await tx
      .update(negativeAssertions)
      .set({ revokedAt: now })
      .where(sql`${negativeAssertions.id} = any(${sql.param(standing.map((r) => r.id))}::uuid[])`);
    const [row] = await tx
      .insert(auditEvents)
      .values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action: 'negative_assertion.revoked',
        subjects: { memberIds: [a, b], negativeGroupIds: groups },
        before: { active: standing.length },
        after: { active: 0 },
        reason,
        createdAt: now,
      })
      .returning({ id: auditEvents.id });
    if (row !== undefined) auditIds.push(row.id);
  }

  const written = await writeMergeLink(tx, {
    a: { identityId: aIdentity, memberId: a },
    b: { identityId: bIdentity, memberId: b },
    confidence: 1,
    method: 'manual',
    evidence: {
      ...(reason === null ? {} : { reason }),
      decidedBy: actor.type,
      members: [...named],
      representatives: [aIdentity, bIdentity],
      ...(standing.length > 0 ? { overrodeAssertion: true } : {}),
    },
    pinned: true,
    actor,
    now,
  });
  auditIds.push(...written.auditIds);
  const [audit] = await tx
    .insert(auditEvents)
    .values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'members.merged',
      subjects: {
        memberIds: [a, b],
        survivor: written.memberId,
        ...(written.linkId !== undefined ? { linkId: written.linkId } : {}),
      },
      before: { members: [a, b] },
      after: { memberId: written.memberId, method: 'manual', pinned: true },
      reason,
      createdAt: now,
    })
    .returning({ id: auditEvents.id });
  if (audit !== undefined) auditIds.push(audit.id);

  return {
    ...base,
    memberId: written.memberId,
    ...(written.linkId !== undefined ? { linkId: written.linkId } : {}),
    alreadyMerged: false,
    assertionsRevoked: standing.length,
    auditIds,
    profilesRebuilt: written.profilesRebuilt,
  };
}
