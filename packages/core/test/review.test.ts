import { describe, expect, it } from 'vitest';
import {
  activityValue,
  grownSignals,
  orderQueue,
  reviewPriority,
  shouldRaiseWeakened,
  shouldReopen,
  skipReviewItem,
  upsertReviewItem,
} from '../src/review.js';
import { scorePair } from '../src/score.js';
import type { ReviewItem } from '../src/types.js';
import { ident } from './helpers.js';

const pairA = () =>
  [
    ident('a', 'slack', [['name', 'Xiomara Quintanilla']]),
    ident('b', 'github', [['name', 'Xiomara Quintanilla']]),
  ] as const;

const pairB = () =>
  [
    ident('a', 'slack', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
    ]),
    ident('b', 'github', [
      ['name', 'Xiomara Quintanilla'],
      ['handle', 'xquintanilla'],
    ]),
  ] as const;

describe('priority', () => {
  it('is score × (1 + log1p(activity of both sides))', () => {
    expect(activityValue(0, 0)).toBe(1);
    expect(activityValue(10, 5)).toBeCloseTo(1 + Math.log1p(15), 10);
    expect(reviewPriority(0.8, 10, 5)).toBeCloseTo(0.8 * (1 + Math.log1p(15)), 10);
    expect(reviewPriority(0.8, -3, 0)).toBe(0.8);
  });
});

describe('skip / reopen', () => {
  it('reopens only when p ≥ skipped_at_score + 0.10', () => {
    const skipped = { status: 'skipped' as const, skippedAtScore: 0.65 };
    expect(shouldReopen(skipped, 0.74)).toBe(false);
    expect(shouldReopen(skipped, 0.75)).toBe(true);
    expect(shouldReopen({ status: 'open', skippedAtScore: 0.65 }, 0.99)).toBe(false);
  });

  it('upsert creates, updates open items, keeps skipped ones below the delta, and reopens naming the new signal', () => {
    const [a, b] = pairA();
    const first = scorePair(a, b);
    const created = upsertReviewItem({
      aIdentityId: 'a',
      bIdentityId: 'b',
      breakdown: first,
      activityA90d: 2,
      activityB90d: 3,
      now: 't1',
    });
    expect(created.action).toBe('create');
    expect(created.item).toMatchObject({
      status: 'open',
      score: first.p,
      createdAt: 't1',
      updatedAt: 't1',
    });
    expect(created.item.priority).toBeCloseTo(first.p * activityValue(2, 3), 10);

    const updated = upsertReviewItem({
      aIdentityId: 'a',
      bIdentityId: 'b',
      breakdown: first,
      activityA90d: 20,
      activityB90d: 3,
      existing: created.item,
      now: 't2',
    });
    expect(updated.action).toBe('update');
    expect(updated.item.priority).toBeGreaterThan(created.item.priority);

    const skipped = skipReviewItem(updated.item, 't3');
    expect(skipped).toMatchObject({ status: 'skipped', skippedAtScore: first.p });

    const kept = upsertReviewItem({
      aIdentityId: 'a',
      bIdentityId: 'b',
      breakdown: first,
      activityA90d: 2,
      activityB90d: 3,
      existing: skipped,
    });
    expect(kept.action).toBe('keep');

    const [a2, b2] = pairB();
    const second = scorePair(a2, b2);
    expect(second.p).toBeGreaterThanOrEqual(first.p + 0.1);
    const reopened = upsertReviewItem({
      aIdentityId: 'a',
      bIdentityId: 'b',
      breakdown: second,
      activityA90d: 2,
      activityB90d: 3,
      existing: skipped,
      now: 't4',
    });
    expect(reopened.action).toBe('reopen');
    if (reopened.action !== 'reopen') throw new Error('unreachable');
    expect(reopened.grown).toEqual(['handle:equal']);
    expect(reopened.item.status).toBe('open');
    expect(reopened.item.skippedAtScore).toBeUndefined();
    expect(reopened.item.evidence[0]).toMatch(
      /^reopened: score 0\.62 → 0\.98 \(new: handle:equal\)/,
    );
  });

  it('reopens accepted, rejected, linked and stale items the matcher asks about again', () => {
    // The matcher only re-scores a pair that is in two members with no
    // standing "not the same" between them: a merge undone with
    // --allow-relink, a split without neverAgain, or a score that fell below
    // the floor and climbed back. Keeping the old status would hide the pair
    // from the queue, where a pair with no row at all would be asked.
    const [a, b] = pairA();
    const before = scorePair(a, b);
    const [a2, b2] = pairB();
    const after = scorePair(a2, b2);
    for (const status of ['accepted', 'rejected', 'linked', 'stale'] as const) {
      const existing: ReviewItem = {
        id: 'r1',
        aIdentityId: 'a',
        bIdentityId: 'b',
        score: 0.1,
        logit: -2,
        breakdown: before,
        evidence: ['old'],
        activityValue: 1,
        priority: 0.1,
        status,
        createdAt: 't0',
      };
      const outcome = upsertReviewItem({
        aIdentityId: 'a',
        bIdentityId: 'b',
        breakdown: after,
        activityA90d: 0,
        activityB90d: 0,
        existing,
        now: 't5',
      });
      expect(outcome.action).toBe('reopen');
      if (outcome.action !== 'reopen') throw new Error('unreachable');
      expect(outcome.grown).toEqual(['handle:equal']);
      expect(outcome.item).toMatchObject({
        id: 'r1',
        status: 'open',
        score: after.p,
        createdAt: 't0',
        updatedAt: 't5',
      });
      expect(outcome.item.evidence[0]).toBe(
        `reopened: was ${status}, score now ${after.p.toFixed(2)} (new: handle:equal)`,
      );
    }
    // An erased row's breakdown is emptied to {}; reopening it must not throw.
    const erased = upsertReviewItem({
      aIdentityId: 'a',
      bIdentityId: 'b',
      breakdown: after,
      activityA90d: 0,
      activityB90d: 0,
      existing: {
        aIdentityId: 'a',
        bIdentityId: 'b',
        score: 0.1,
        logit: -2,
        breakdown: {} as ReviewItem['breakdown'],
        evidence: [],
        activityValue: 1,
        priority: 0.1,
        status: 'stale',
      },
    });
    expect(erased.action).toBe('reopen');
  });

  it('grownSignals lists growth largest-first', () => {
    const [a, b] = pairA();
    const [a2, b2] = pairB();
    expect(grownSignals(scorePair(a, b), scorePair(a2, b2))).toEqual(['handle:equal']);
    expect(grownSignals(scorePair(a2, b2), scorePair(a, b))).toEqual([]);
  });
});

describe('link.weakened', () => {
  it('fires for unpinned system links below the review floor only', () => {
    expect(shouldRaiseWeakened({ method: 'probabilistic', pinned: false }, 0.5, 0.6)).toBe(true);
    expect(
      shouldRaiseWeakened({ method: 'deterministic:verified_email', pinned: false }, 0.5, 0.6),
    ).toBe(true);
    expect(shouldRaiseWeakened({ method: 'probabilistic', pinned: true }, 0.5, 0.6)).toBe(false);
    expect(shouldRaiseWeakened({ method: 'probabilistic', pinned: false }, 0.7, 0.6)).toBe(false);
    expect(shouldRaiseWeakened({ method: 'review', pinned: false }, 0.1, 0.6)).toBe(false);
    expect(shouldRaiseWeakened({ method: 'manual', pinned: false }, 0.1, 0.6)).toBe(false);
    expect(
      shouldRaiseWeakened({ method: 'probabilistic', pinned: false, removedAt: 'x' }, 0.1, 0.6),
    ).toBe(false);
  });
});

describe('orderQueue', () => {
  it('sorts by priority, then score, then pair', () => {
    const items = [
      { priority: 1, score: 0.9, aIdentityId: 'b', bIdentityId: 'c' },
      { priority: 2, score: 0.7, aIdentityId: 'a', bIdentityId: 'z' },
      { priority: 1, score: 0.9, aIdentityId: 'a', bIdentityId: 'b' },
      { priority: 1, score: 0.95, aIdentityId: 'x', bIdentityId: 'y' },
    ];
    expect(orderQueue(items).map((i) => `${i.aIdentityId}${i.bIdentityId}`)).toEqual([
      'az',
      'xy',
      'ab',
      'bc',
    ]);
  });
});
