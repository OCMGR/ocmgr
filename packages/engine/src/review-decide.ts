import { erasedGuard, erasedIdentityGuard } from './erasedGuard.js';
import { memberAnchor } from './member-anchor.js';
import { captureAccountCounts } from './segment-transition-details.js';
/**
 * Deciding a review item: the one code path behind `POST /review/{id}:decide`,
 * `ocmgr review decide` and the `resolve_review_item` MCP tool.
 *
 * Three decisions, none of them destructive (AGENTS.md ground rule 2):
 *
 * - `merge` inserts one link through `@ocmgr/db`'s `link()`, which takes the
 *   workspace lock, merges the two members, repoints identities and writes the
 *   `link.added` / `member.merged` audit rows. Undoing it is removing the link.
 * - `not_same` writes the cross-product of both members' identities as negative
 *   assertions under one group id, which is what the database trigger then reads
 *   to refuse any future link between the two. Revoking the group undoes it.
 * - `skip` records the score it was skipped at, so core's reopen rule can bring
 *   it back when the evidence grows.
 *
 * Every decision also writes a `match_decisions` row — the weight-tuning log,
 * carrying the breakdown as it stood — and one `audit_events` row, so a decision
 * made by an agent over MCP is indistinguishable in the record from one made by
 * a human in the UI except for its actor.
 *
 * Deciding an item that already carries that decision is a no-op that reports
 * `alreadyDecided`, so a retried tool call cannot write a second link or a
 * second set of assertions. A *different* decision on a settled item is a
 * conflict, not a silent overwrite. A decision is settled only while the graph
 * still says it: a merge while its pair is one member, a "not the same" while
 * an assertion holds them apart. After its link is removed, `merge` again is a
 * fresh merge; after an override merged the pair, `not_same` is refused as it
 * would be on any pair in one member.
 */

import { randomUUID } from 'node:crypto';
import { type Actor, type ReviewItem, type ReviewStatus, skipReviewItem } from '@ocmgr/core';
import { clockNow, fenceSavepoint, link, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import {
  IdentityNotFoundError,
  ReviewDecisionConflictError,
  ReviewItemNotFoundError,
} from './errors.js';
import {
  recordMemberMerged,
  recordMergedSegmentChanges,
  recordMergedTagChanges,
  recordReviewDecided,
} from './events-hooks.js';
import { recomputeProfiles } from './profiles.js';
import {
  type ReviewMergePreview,
  reviewMergePreview,
  reviewSegmentSnapshot,
} from './review-preview.js';
import { type MergeFollowUps, mergeFollowUps } from './segment-statuses.js';

const { auditEvents, identities, matchDecisions, negativeAssertions, reviewItems } = schema;

export const REVIEW_DECISIONS = ['merge', 'not_same', 'skip'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export interface ResolveReviewItemInput {
  reviewItemId: string;
  decision: ReviewDecision;
  /** Why, in the decider's words; stored on the link, the assertions and the audit row. */
  reason?: string;
  /** Default `{type: 'user'}`. MCP passes `{type: 'api', id: <client>}`. */
  actor?: Actor;
  now?: Date;
  groupId?: string;
  /** The review event reversed when reapplying a skip. */
  undoOf?: string;
  dryRun?: boolean;
  /** Internal: include a preview while a batch keeps its simulated changes until rollback. */
  includePreview?: boolean;
}

export interface ResolveReviewItemResult {
  dryRun?: boolean;
  preview?: ReviewMergePreview;
  reviewItemId: string;
  decision: ReviewDecision;
  /** The item's status after the decision. */
  status: ReviewStatus;
  /** True when the item already carried this decision and nothing was written. */
  alreadyDecided: boolean;
  a: { identityId: string; memberId: string };
  b: { identityId: string; memberId: string };
  /** `merge`: the link that was inserted (absent when both sides were already one member). */
  linkId?: string;
  /** `merge`: the member that survived and now holds both sides. */
  memberId?: string;
  /** `not_same`: how many identity pairs were asserted apart, under `negativeGroupId`. */
  negativeAssertions?: number;
  negativeGroupId?: string;
  /** `skip`: the score the reopen rule will measure against. */
  skippedAtScore?: number;
  /** `audit_events.id`s written by this decision. */
  auditIds: string[];
  profilesRebuilt: number;
}

const TERMINAL: Record<ReviewDecision, ReviewStatus> = {
  merge: 'accepted',
  not_same: 'rejected',
  skip: 'skipped',
};

const DECISION_KIND = {
  merge: 'accept',
  not_same: 'reject',
  skip: 'skip',
} as const;

async function identitiesOfMember(tx: TenantTx, memberId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: identities.id })
    .from(identities)
    .where(eq(identities.memberId, memberId))
    .orderBy(identities.id);
  return rows.map((r) => r.id);
}

async function memberOf(tx: TenantTx, identityId: string): Promise<string> {
  const [row] = await tx
    .select({ memberId: identities.memberId })
    .from(identities)
    .where(eq(identities.id, identityId))
    .limit(1);
  if (row === undefined) throw new IdentityNotFoundError(identityId);
  return row.memberId;
}

/** Active "not the same" groups between any identity of one member and any of the other. */
export async function standingNotSameGroups(
  tx: TenantTx,
  aMember: string,
  bMember: string,
): Promise<string[]> {
  const aIds = await identitiesOfMember(tx, aMember);
  const bIds = await identitiesOfMember(tx, bMember);
  const [ids, other] = aIds.length <= bIds.length ? [aIds, bMember] : [bIds, aMember];
  // Start from the member with fewer accounts and look each one up by itself.
  // With stale statistics a statement for all of them reads every assertion in
  // the workspace, and a batch asks this once per pair (ADR 0039).
  const { rows } = await tx.execute<{ group_id: string }>(sql`
    select distinct n.group_id
    from unnest(${sql.param(ids)}::uuid[]) account(id)
    cross join lateral (
      (select group_id, b_identity_id as other from ${negativeAssertions}
        where workspace_id = ${tx.workspaceId}::uuid and a_identity_id = account.id
          and revoked_at is null)
      union all
      (select group_id, a_identity_id from ${negativeAssertions}
        where workspace_id = ${tx.workspaceId}::uuid and b_identity_id = account.id
          and revoked_at is null)
      offset 0
    ) n
    where (select i.member_id from ${identities} i
      where i.workspace_id = ${tx.workspaceId}::uuid and i.id = n.other) = ${other}::uuid
  `);
  return rows.map((row) => row.group_id).sort();
}

/** How to overrule a standing "not the same": the one call that revokes one. */
function notSameHint(aMember: string, bMember: string): string {
  return `The "not the same" is on file. To say they are one person after all, use merge_members with override_assertion (CLI: \`ocmgr members merge ${aMember} ${bMember} --override-assertion\`): the assertion is revoked, not deleted, and any supplied reason is recorded.`;
}

/**
 * Other undecided items between the same two members, both directions.
 *
 * A "not the same" is a decision about the two *members*, so it answers every
 * open or skipped item between any identity of one and any of the other.
 */
async function siblingItems(
  tx: TenantTx,
  itemId: string,
  aIds: readonly string[],
  bIds: readonly string[],
) {
  const out = new Map<
    string,
    { id: string; aIdentityId: string; bIdentityId: string; status: string; score: number }
  >();
  for (const aSlice of chunk([...aIds])) {
    for (const bSlice of chunk([...bIds])) {
      const rows = await tx
        .select({
          id: reviewItems.id,
          aIdentityId: reviewItems.aIdentityId,
          bIdentityId: reviewItems.bIdentityId,
          status: reviewItems.status,
          score: reviewItems.score,
        })
        .from(reviewItems)
        .where(
          and(
            inArray(reviewItems.status, ['open', 'skipped']),
            or(
              and(
                inArray(reviewItems.aIdentityId, aSlice),
                inArray(reviewItems.bIdentityId, bSlice),
              ),
              and(
                inArray(reviewItems.aIdentityId, bSlice),
                inArray(reviewItems.bIdentityId, aSlice),
              ),
            ),
          ),
        );
      for (const r of rows) if (r.id !== itemId) out.set(r.id, r);
    }
  }
  return [...out.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

async function writeAudit(
  tx: TenantTx,
  actor: Actor,
  action: string,
  subjects: Record<string, unknown>,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  reason: string | undefined,
  now: Date,
  groupId?: string,
  undoOf?: string,
): Promise<string> {
  const [row] = await tx
    .insert(auditEvents)
    .values({
      groupId: groupId ?? null,
      undoOf: undoOf ?? null,
      actorType: actor.type,
      actorId: actor.id ?? null,
      action,
      subjects,
      before,
      after,
      reason: reason ?? null,
      createdAt: now,
    })
    .returning({ id: auditEvents.id });
  if (row === undefined) throw new Error('audit insert returned no row');
  return row.id;
}

/** Two identities a person has said are one person, and the members each is in now. */
export interface MergeLinkInput {
  groupId?: string;
  a: { identityId: string; memberId: string };
  b: { identityId: string; memberId: string };
  confidence: number;
  /** `review` for a queue decision, `manual` for `merge_members`. */
  method: 'review' | 'manual';
  evidence: Record<string, unknown>;
  /** Pinned: a later re-match or a system actor cannot remove it (ADR 0006). */
  pinned?: boolean;
  actor: Actor;
  now: Date;
}

export interface MergeLinkResult {
  /** Absent when the two were already one member and nothing was linked. */
  linkId?: string;
  /** The member that holds both sides now. */
  memberId: string;
  auditIds: string[];
  profilesRebuilt: number;
}

/**
 * The link-writing half of a merge decision, with no queued item behind it
 * (ADR 0036, decision 8).
 *
 * `resolveReviewItem` calls it with the item's score and breakdown;
 * `mergeMembers` calls it for a person who found the pair themselves. Either
 * way it is one `link()` — the workspace lock, the cluster delta, the
 * `link.added` / `member.merged` audit rows, the negative-assertion trigger —
 * then the segment changes the merge caused, the golden record rebuilt, and
 * `member.merged` announced. A pair that is already one member writes no link
 * and announces nothing: there is nothing to merge.
 */
export async function writeMergeLink(
  tx: TenantTx,
  input: MergeLinkInput,
): Promise<MergeLinkResult> {
  await lockWorkspace(tx, 'exclusive', 'review.merge');
  await erasedIdentityGuard(tx, [input.a.identityId, input.b.identityId]);
  const accountCounts = await captureAccountCounts(tx, [input.a.memberId, input.b.memberId]);
  const auditIds: string[] = [];
  let linkId: string | undefined;
  let memberId = input.a.memberId;
  let followUps: MergeFollowUps | undefined;
  if (input.a.memberId !== input.b.memberId) {
    // The review item already names exact account endpoints. Record stable
    // representatives for its members too, so undo keeps their ids with them.
    await memberAnchor(tx, input.a.memberId);
    await memberAnchor(tx, input.b.memberId);
    const applied = await link(tx, input.a.identityId, input.b.identityId, {
      rebuildInline: true,
      confidence: input.confidence,
      method: input.method,
      evidence: input.evidence,
      createdBy: input.actor,
      ...(input.pinned === true ? { pinned: true } : {}),
      now: input.now,
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    });
    await recordMergedSegmentChanges(tx, applied.segmentChanges);
    if (applied.segmentChanges) followUps = mergeFollowUps(applied.segmentChanges);
    await recordMergedTagChanges(tx, applied.tagChanges);
    auditIds.push(...applied.auditIds);
    linkId = applied.linkId;
    memberId = await memberOf(tx, input.a.identityId);
  }
  const rebuilt = await recomputeProfiles(tx, [memberId], {
    membershipChanged: true,
    accountChange: { before: accountCounts, cause: 'link' },
    ...(followUps ? { mergeFollowUps: followUps } : {}),
    now: input.now,
    ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
  });
  if (input.a.memberId !== input.b.memberId) {
    await recordMemberMerged(tx, {
      memberId,
      mergedMemberIds: [memberId === input.a.memberId ? input.b.memberId : input.a.memberId],
      method: input.method,
      ...(linkId !== undefined ? { linkId } : {}),
      now: input.now,
    });
  }
  return {
    ...(linkId !== undefined ? { linkId } : {}),
    memberId,
    auditIds,
    profilesRebuilt: rebuilt.members,
  };
}

class ReviewDryRun<T> {
  constructor(readonly result: T) {}
}

/** Savepoints preserve the tenant handle and roll back every derived write on a dry run. */
export async function reviewSavepoint<T>(
  tx: TenantTx,
  dryRun: boolean,
  work: (nested: TenantTx) => Promise<T>,
): Promise<T> {
  try {
    return await fenceSavepoint(() =>
      tx.transaction(async (nested) => {
        const result = await work(Object.assign(nested, { workspaceId: tx.workspaceId }));
        if (dryRun) throw new ReviewDryRun(result);
        return result;
      }),
    );
  } catch (error) {
    if (error instanceof ReviewDryRun) return error.result as T;
    throw error;
  }
}

/** Rolled-back identifiers must never look like persisted receipts. */
export function reviewDryRunResult(result: ResolveReviewItemResult): ResolveReviewItemResult {
  const { linkId: _link, negativeGroupId: _group, ...preview } = result;
  return { ...preview, dryRun: true, auditIds: [], profilesRebuilt: 0 };
}

export async function resolveReviewItem(
  tx: TenantTx,
  input: ResolveReviewItemInput,
): Promise<ResolveReviewItemResult> {
  if (input.dryRun) {
    const result = await reviewSavepoint(tx, true, (nested) =>
      resolveReviewItem(nested, { ...input, dryRun: false, includePreview: true }),
    );
    return reviewDryRunResult(result);
  }
  await lockWorkspace(tx, 'exclusive', 'review.resolve');
  const before =
    input.includePreview && input.decision === 'merge'
      ? await reviewSegmentSnapshot(tx, input.reviewItemId)
      : undefined;
  const result = await decideReviewItem(tx, input);
  if (before && result.memberId)
    result.preview = await reviewMergePreview(tx, result.memberId, before);
  return result;
}

// Skip undo compares the review update with its audit timestamp. Keep both
// writes on the same clock tick, distinct from any earlier skip or undo.
export function nextSkipTime(now: Date, updatedAt: Date): Date {
  return new Date(Math.max(now.getTime(), updatedAt.getTime() + 1));
}

async function decideReviewItem(
  tx: TenantTx,
  input: ResolveReviewItemInput,
): Promise<ResolveReviewItemResult> {
  await lockWorkspace(tx, 'exclusive', 'review.decide');
  const actor: Actor = input.actor ?? { type: 'user' };
  const [item] = await tx
    .select()
    .from(reviewItems)
    .where(eq(reviewItems.id, input.reviewItemId))
    .limit(1);
  if (item === undefined) throw new ReviewItemNotFoundError(input.reviewItemId);
  const at = input.now ?? (await clockNow(tx));
  const now = input.decision === 'skip' ? nextSkipTime(at, item.updatedAt) : at;

  const aMember = await memberOf(tx, item.aIdentityId);
  const bMember = await memberOf(tx, item.bIdentityId);
  await erasedGuard(tx, [aMember, bMember]);
  // A retained item can name a twin whose mixed holder is still live. Neither
  // a merge nor a negative assertion may use that erased account as evidence.
  await erasedIdentityGuard(tx, [item.aIdentityId, item.bIdentityId]);
  const base = {
    reviewItemId: item.id,
    decision: input.decision,
    a: { identityId: item.aIdentityId, memberId: aMember },
    b: { identityId: item.bIdentityId, memberId: bMember },
  };

  /*
   * A decided item is settled only while the graph still says what its status
   * says. A split, or a bulk unmerge without allow-relink, leaves a merge's
   * item `accepted` or `linked` with the pair in two members (`unmerge_link`
   * reopens it with allow-relink and otherwise moves it to `rejected`); `merge_members
   * --override-assertion` revokes a "not the same" and links the pair, and
   * leaves its item `rejected`. Such an item is answered as an undecided one:
   * the same decision again is a fresh decision, through the checks a fresh
   * one gets, rather than an `alreadyDecided` report about a decision that no
   * longer stands; and another decision is not a conflict with it, nor told
   * to undo a link or revoke an assertion that is already gone.
   */
  const stale =
    item.status === 'accepted' || item.status === 'linked'
      ? aMember !== bMember
      : item.status === 'rejected'
        ? aMember === bMember || (await standingNotSameGroups(tx, aMember, bMember)).length === 0
        : false;
  // Idempotency: the same decision twice writes once. `linked` counts as
  // already merged — the matcher closes an item that way when the pair became
  // co-membered by some other route.
  const sameDecision =
    item.status === TERMINAL[input.decision] ||
    (input.decision === 'merge' && item.status === 'linked');
  if (sameDecision && !stale) {
    return {
      ...base,
      status: item.status,
      alreadyDecided: true,
      ...(item.skippedAtScore !== null ? { skippedAtScore: item.skippedAtScore } : {}),
      ...(input.decision === 'merge' && aMember === bMember ? { memberId: aMember } : {}),
      auditIds: [],
      profilesRebuilt: 0,
    };
  }
  /*
   * The hints name the calls that change a settled answer. Nothing revokes an
   * assertion group on its own, and the item keeps its status afterwards — the
   * matcher reopens it only if the pair comes back into the review band — so
   * "undo it, then decide it again" would be refused a second time.
   */
  if (!stale && (item.status === 'accepted' || item.status === 'rejected')) {
    throw new ReviewDecisionConflictError(
      item.id,
      `review item ${item.id} is already ${item.status}`,
      item.status === 'accepted'
        ? `The merge is on file. Find its link with \`ocmgr members explain ${aMember}\` and undo it with unmerge_link (CLI: \`ocmgr merge undo <linkId> --reason …\`): by default that records "not the same" itself, and with allow_relink the matcher re-scores the pair instead.`
        : notSameHint(aMember, bMember),
    );
  }

  const auditIds: string[] = [];
  const result: ResolveReviewItemResult = {
    ...base,
    status: TERMINAL[input.decision],
    alreadyDecided: false,
    auditIds,
    profilesRebuilt: 0,
  };

  if (input.decision === 'merge') {
    /*
     * A "not the same" decided on another item between these two members
     * covers this pair too. An assertion can also exist while this item stays
     * open, and the matcher drops negated pairs before it reads their items.
     * Check here rather than leave it to `links_reject_negated`, whose
     * check_violation is not a database outage and must not be reported as one:
     * it is a decision somebody already made, and the hint says how to undo it.
     */
    if (aMember !== bMember) {
      const groups = await standingNotSameGroups(tx, aMember, bMember);
      if (groups.length > 0) {
        throw new ReviewDecisionConflictError(
          item.id,
          `somebody has said these two are not the same person (assertion group ${groups.join(', ')})`,
          `Decide this item not_same, or: ${notSameHint(aMember, bMember)}`,
        );
      }
    }
    // Erasure retains (and stales) review rows. A caller can still hold their
    // IDs, but those rows must not reconnect erased accounts to a live person.
    // The graph fence also covers the interval between erasure's two phases.
    const written = await writeMergeLink(tx, {
      a: base.a,
      b: base.b,
      confidence: item.score,
      method: 'review',
      evidence: {
        reviewItemId: item.id,
        decidedBy: actor.type,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(item.breakdown as Record<string, unknown>),
      },
      actor,
      now,
      ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
    });
    auditIds.push(...written.auditIds);
    if (written.linkId !== undefined) result.linkId = written.linkId;
    result.memberId = written.memberId;
    result.profilesRebuilt = written.profilesRebuilt;
    await tx
      .update(reviewItems)
      .set({ status: 'accepted', updatedAt: now })
      .where(eq(reviewItems.id, item.id));
  } else if (input.decision === 'not_same') {
    if (aMember === bMember) {
      throw new ReviewDecisionConflictError(
        item.id,
        `both identities are already in member ${aMember}`,
        'Split one of them out first (`ocmgr merge split <identityId>`), then decide.',
      );
    }
    const groupId = input.groupId ?? randomUUID();
    const aIds = await identitiesOfMember(tx, aMember);
    const bIds = await identitiesOfMember(tx, bMember);
    const rows = aIds.flatMap((x) =>
      bIds.map((y) => {
        const [p, q] = x < y ? [x, y] : [y, x];
        return {
          aIdentityId: p,
          bIdentityId: q,
          authorType: actor.type,
          authorId: actor.id ?? null,
          reason: input.reason ?? null,
          groupId,
          createdAt: now,
        };
      }),
    );
    for (const slice of chunk(rows)) await tx.insert(negativeAssertions).values(slice);
    await tx
      .update(reviewItems)
      .set({ status: 'rejected', updatedAt: now })
      .where(eq(reviewItems.id, item.id));
    result.negativeAssertions = rows.length;
    result.negativeGroupId = groupId;
    /*
     * The assertions cover every identity pair between the two members, so they
     * answer every other undecided item between them too. Close them here:
     * the matcher drops negated pairs before it reads their items, so nothing
     * else would close them. Each gets its own `review.decided` row naming the
     * item that decided it and the group to revoke, and is announced the same
     * way. No `match_decisions` row: nobody weighed that pair's breakdown.
     */
    const siblings = await siblingItems(tx, item.id, aIds, bIds);
    for (const slice of chunk(siblings.map((s) => s.id))) {
      await tx
        .update(reviewItems)
        .set({ status: 'rejected', updatedAt: now })
        .where(inArray(reviewItems.id, slice));
    }
    for (const sibling of siblings) {
      auditIds.push(
        await writeAudit(
          tx,
          actor,
          'review.decided',
          {
            reviewItemId: sibling.id,
            aIdentityId: sibling.aIdentityId,
            bIdentityId: sibling.bIdentityId,
            decision: input.decision,
            negativeGroupId: groupId,
            decidedWith: item.id,
          },
          { status: sibling.status, score: sibling.score },
          { status: 'rejected' },
          input.reason,
          now,
          input.groupId,
        ),
      );
      await recordReviewDecided(tx, {
        reviewItemId: sibling.id,
        decision: input.decision,
        aIdentityId: sibling.aIdentityId,
        bIdentityId: sibling.bIdentityId,
        actorType: actor.type,
        now,
      });
    }
  } else {
    const skipped = skipReviewItem(
      {
        id: item.id,
        aIdentityId: item.aIdentityId,
        bIdentityId: item.bIdentityId,
        score: item.score,
        logit: item.logit,
        breakdown: item.breakdown as unknown as ReviewItem['breakdown'],
        evidence: item.evidence,
        activityValue: item.activityValue,
        priority: item.priority ?? item.score * item.activityValue,
        status: item.status,
      },
      now.toISOString(),
    );
    await tx
      .update(reviewItems)
      .set({
        status: 'skipped',
        skippedAtScore: skipped.skippedAtScore ?? item.score,
        updatedAt: now,
      })
      .where(eq(reviewItems.id, item.id));
    result.skippedAtScore = skipped.skippedAtScore ?? item.score;
  }

  await tx.insert(matchDecisions).values({
    reviewItemId: item.id,
    decision: DECISION_KIND[input.decision],
    score: item.score,
    breakdown: item.breakdown,
    actorType: actor.type,
    actorId: actor.id ?? null,
    createdAt: now,
  });
  auditIds.push(
    await writeAudit(
      tx,
      actor,
      'review.decided',
      {
        reviewItemId: item.id,
        aIdentityId: item.aIdentityId,
        bIdentityId: item.bIdentityId,
        decision: input.decision,
        ...(result.linkId !== undefined ? { linkId: result.linkId } : {}),
        ...(result.negativeGroupId !== undefined
          ? { negativeGroupId: result.negativeGroupId }
          : {}),
      },
      { status: item.status, score: item.score },
      { status: result.status },
      input.reason,
      now,
      input.groupId,
      input.undoOf,
    ),
  );
  /*
   * Outbound events (ADR 0017), in this transaction rather than after it.
   *
   * A merge emits two: `review.item_decided`, which is about the queue, and
   * `member.merged`, which is about the graph — the second written by
   * `writeMergeLink` above, before this one. They are
   * separate because subscribers are: a Slack bot watching the review queue
   * wants the first and a warehouse sync wants the second, and folding them
   * into one topic would make each of them filter the other's events out.
   */
  await recordReviewDecided(tx, {
    reviewItemId: item.id,
    decision: input.decision,
    aIdentityId: item.aIdentityId,
    bIdentityId: item.bIdentityId,
    actorType: actor.type,
    ...(result.memberId !== undefined ? { memberId: result.memberId } : {}),
    now,
  });
  return result;
}

/** Review items by status with the counts the CLI and the MCP queue tool report. */
export async function reviewCounts(tx: TenantTx): Promise<Record<string, number>> {
  const rows = await tx
    .select({ status: reviewItems.status, n: sql<number>`count(*)::int` })
    .from(reviewItems)
    .groupBy(reviewItems.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** Ids of the review items in a set of ids that exist, for a caller validating input. */
export async function existingReviewItemIds(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const slice of chunk([...new Set(ids)])) {
    if (slice.length === 0) continue;
    const rows = await tx
      .select({ id: reviewItems.id })
      .from(reviewItems)
      .where(inArray(reviewItems.id, slice));
    for (const r of rows) out.add(r.id);
  }
  return out;
}

export { ReviewDecisionConflictError, ReviewItemNotFoundError } from './errors.js';
