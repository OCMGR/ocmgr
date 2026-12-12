/**
 * `fixturePairs` and the harness have separate scoring preambles, so they must
 * see the same community: the same candidate pairs, out of the same blocking
 * keys, scored by the same function.
 * The harness is run with its seeded negatives switched off, because those are
 * a simulated reviewer's corrections and a calibration is measured against the
 * truth instead.
 */
import { describe, expect, it } from 'vitest';
import { generate } from '../src/generate.js';
import { runHarness } from '../src/harness.js';
import { fixturePairs } from '../src/pairs.js';

describe('fixture pairs', () => {
  const fixture = generate({ humans: 500, seed: '7', noise: 'medium' });

  it('sees the candidate pairs the harness sees', () => {
    const harness = runHarness(fixture, { seededNegatives: 0 });
    const { pairs } = fixturePairs(fixture);
    expect(pairs).toHaveLength(harness.candidates);
    expect(pairs.filter((p) => p.same)).toHaveLength(harness.prior.samePairs);
    expect(pairs.filter((p) => !p.same)).toHaveLength(harness.prior.differentPairs);
  });

  it('carries the breakdown and the ground truth for each pair', () => {
    const { pairs, byId } = fixturePairs(fixture);
    const auto = pairs.filter((p) => p.breakdown.decision === 'auto');
    const review = pairs.filter((p) => p.breakdown.decision === 'review');
    expect(auto.length).toBeGreaterThan(0);
    expect(review.length).toBeGreaterThan(0);
    for (const p of pairs.slice(0, 50)) {
      expect(byId.get(p.a)?.id).toBe(p.a);
      expect(p.breakdown.p).toBeGreaterThanOrEqual(0);
      expect(typeof p.same).toBe('boolean');
    }
  });

  it('is deterministic for a seed', () => {
    const one = fixturePairs(generate({ humans: 200, seed: '7', noise: 'low' })).pairs;
    const two = fixturePairs(generate({ humans: 200, seed: '7', noise: 'low' })).pairs;
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });
});
