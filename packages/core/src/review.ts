/**
 * Review queue logic: priority, skip/reopen, and the `link.weakened` rule.
 *
 * `priority = score × activity_value`, `activity_value = 1 + log1p(activity_90d)`
 * where `activity_90d` is the summed 90-day activity of both sides. A skipped item
 * reopens only when its score climbs by at least `reopenDelta` (0.10) over the
 * score it was skipped at, and the evidence names the signals that grew.
 */

import { compareStrings } from './compare.js';
import type { Link, ReviewItem, ScoreBreakdown } from './types.js';

export const REOPEN_DELTA = 0.1;

export function activityValue(activityA90d: number, activityB90d: number): number {
  return 1 + Math.log1p(Math.max(0, activityA90d) + Math.max(0, activityB90d));
}

export function reviewPriority(score: number, activityA90d: number, activityB90d: number): number {
  return score * activityValue(activityA90d, activityB90d);
}

/** Whether a skipped item should reopen at the new score. */
export function shouldReopen(
  item: Pick<ReviewItem, 'status' | 'skippedAtScore'>,
  newScore: number,
  reopenDelta = REOPEN_DELTA,
): boolean {
  if (item.status !== 'skipped') return false;
  const floor = item.skippedAtScore ?? 0;
  return newScore >= floor + reopenDelta - 1e-12;
}

/** Signals whose contribution grew between two breakdowns, largest growth first. */
export function grownSignals(before: ScoreBreakdown, after: ScoreBreakdown): string[] {
  const prev = new Map(before.signals.map((s) => [s.signal, s.weight]));
  const growth = (s: ScoreBreakdown['signals'][number]): number =>
    s.weight - (prev.get(s.signal) ?? 0);
  return after.signals
    .filter((s) => growth(s) > 1e-9)
    .sort((x, y) => growth(y) - growth(x))
    .map((s) => `${s.signal}${s.variant !== undefined ? `:${s.variant}` : ''}`);
}

export interface UpsertReviewInput {
  aIdentityId: string;
  bIdentityId: string;
  breakdown: ScoreBreakdown;
  activityA90d: number;
  activityB90d: number;
  /** The existing item for this pair, if any. */
  existing?: ReviewItem;
  now?: string;
  reopenDelta?: number;
}

export type UpsertReviewOutcome =
  | { action: 'create'; item: ReviewItem }
  | { action: 'update'; item: ReviewItem }
  | { action: 'reopen'; item: ReviewItem; grown: string[] }
  | { action: 'keep'; item: ReviewItem };

/**
 * Create or update the review item for a pair after (re)scoring. Open items are
 * updated in place; skipped items reopen only past the delta.
 *
 * Every other status reopens. The caller (`matchIdentities`) only asks about a
 * pair that scored in the review band, is in two members, and has no standing
 * "not the same" between them — so an `accepted`, `rejected`, `linked` or
 * `stale` row reaching here describes a pair that is no longer what that status
 * says. `linked` and `accepted` mean the link that joined them was removed
 * without an assertion: `unmerge_link --allow-relink`, or a split without
 * `neverAgain`, both documented as "reconsidered when better evidence arrives";
 * `rejected` means its assertion was revoked (a merge with
 * `override_assertion`, itself since undone); `stale` means a score that fell
 * below the floor has climbed back into the band. Keeping any of them would
 * leave the pair out of the queue for good, while the same pair with no row
 * at all would be asked about, and with a person's decision already undone
 * the old status would also refuse `review decide` on the item. The decision
 * itself is kept in `match_decisions` and the audit log. Reopening an
 * `accepted` or `rejected` row adds a `review.reopened` audit
 * row beside it (`matchIdentities`) rather than rewriting either.
 *
 * `skipped` is the exception above and stays one: a skip is "ask me again
 * when the evidence grows", so it reopens only past the delta, never because
 * the pair was scored again.
 */
export function upsertReviewItem(input: UpsertReviewInput): UpsertReviewOutcome {
  const { breakdown, existing } = input;
  const score = breakdown.p;
  const av = activityValue(input.activityA90d, input.activityB90d);
  const base = {
    aIdentityId: input.aIdentityId,
    bIdentityId: input.bIdentityId,
    score,
    logit: breakdown.logit,
    breakdown,
    evidence: [...breakdown.evidence],
    activityValue: av,
    priority: score * av,
    ...(input.now !== undefined ? { updatedAt: input.now } : {}),
  };

  if (existing === undefined) {
    return {
      action: 'create',
      item: {
        ...base,
        status: 'open',
        ...(input.now !== undefined ? { createdAt: input.now } : {}),
      },
    };
  }

  if (existing.status === 'open') {
    return { action: 'update', item: { ...existing, ...base, status: 'open' } };
  }

  if (existing.status === 'skipped') {
    if (!shouldReopen(existing, score, input.reopenDelta))
      return { action: 'keep', item: existing };
    const grown = grownSignals(existing.breakdown, breakdown);
    const from = existing.skippedAtScore?.toFixed(2) ?? '?';
    const note = `reopened: score ${from} → ${score.toFixed(2)}${
      grown.length > 0 ? ` (new: ${grown.join(', ')})` : ''
    }`;
    const { skippedAtScore: _dropped, ...rest } = existing;
    return {
      action: 'reopen',
      item: { ...rest, ...base, evidence: [note, ...base.evidence], status: 'open' },
      grown,
    };
  }

  // Erasure scrubs a row's breakdown as it stales it: the free text goes and
  // the signals stay (`SCRUBBED_BREAKDOWN` in the engine's redact.ts), and a
  // malformed breakdown is emptied to `{}`. Such a row is never re-scored
  // (its member is excluded), but a missing list is no growth.
  const grown = Array.isArray(existing.breakdown?.signals)
    ? grownSignals(existing.breakdown, breakdown)
    : [];
  const note = `reopened: was ${existing.status}, score now ${score.toFixed(2)}${
    grown.length > 0 ? ` (new: ${grown.join(', ')})` : ''
  }`;
  const { skippedAtScore: _dropped, ...rest } = existing;
  return {
    action: 'reopen',
    item: { ...rest, ...base, evidence: [note, ...base.evidence], status: 'open' },
    grown,
  };
}

/** Mark an item skipped, remembering the score for the reopen rule. */
export function skipReviewItem(item: ReviewItem, now?: string): ReviewItem {
  return {
    ...item,
    status: 'skipped',
    skippedAtScore: item.score,
    ...(now !== undefined ? { updatedAt: now } : {}),
  };
}

/**
 * A system link whose re-score falls below the review floor raises a
 * `link.weakened` review item unless pinned. Human links are never re-judged.
 */
export function shouldRaiseWeakened(
  link: Pick<Link, 'method' | 'pinned' | 'removedAt'>,
  newScore: number,
  reviewThreshold: number,
): boolean {
  if (link.removedAt !== undefined || link.pinned) return false;
  const system = link.method === 'probabilistic' || link.method.startsWith('deterministic:');
  return system && newScore < reviewThreshold;
}

/** Sort open items best-first: priority desc, then score desc, then stable pair order. */
export function orderQueue<
  T extends Pick<ReviewItem, 'priority' | 'score' | 'aIdentityId' | 'bIdentityId'>,
>(items: readonly T[]): T[] {
  return [...items].sort(
    (x, y) =>
      y.priority - x.priority ||
      y.score - x.score ||
      compareStrings(x.aIdentityId, y.aIdentityId) ||
      compareStrings(x.bIdentityId, y.bIdentityId),
  );
}
