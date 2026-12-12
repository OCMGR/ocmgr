/**
 * Worked scoring examples, each landing in its stated tier. `pnpm test:matcher` runs this file.
 */
import { describe, expect, it } from 'vitest';
import { keyId } from '../../src/blocking.js';
import { DEFAULT_SCORING, scorePair } from '../../src/score.js';
import { ident, type ObsSpec } from '../helpers.js';

describe('scoring worked examples', () => {
  it('handle 3.5 + name 4.0 + avatar 4.0 → 0.9997 auto', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['handle', 'xquintanilla'],
        ['name', 'Xiomara Quintanilla'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      ident('b', 'github', [
        ['handle', 'xquintanilla'],
        ['name', 'Xiomara Quintanilla'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
    );
    expect(r.logit).toBeCloseTo(8.0, 6);
    expect(r.p).toBeCloseTo(0.9997, 4);
    expect(r.decision).toBe('auto');
    expect(r.anchors).toEqual(['handle', 'avatar']);
  });

  /**
   * The plan's arithmetic is 3.5 + 4.0 − 3.5 = 4.0, p 0.98, but
   * `xquintanilla` is Xiomara Quintanilla's own initial+last, so the two rows
   * are one fact and the pair waits for a human unless something independent
   * agrees. The scored example the plan quotes is the second half: add the
   * shared photograph and it auto-links.
   */
  it('rare handle 3.5 + rare name 4.0 → 0.98, and review until a third signal agrees', () => {
    const keyCounts = new Map([
      [keyId('handle_stem', 'xquintanilla'), 1],
      [keyId('name_key', 'quintanilla xiomara'), 1],
    ]);
    const pair = (extra: ObsSpec[] = []) =>
      scorePair(
        ident('a', 'slack', [
          ['handle', 'xquintanilla'],
          ['name', 'Xiomara Quintanilla'],
          ...extra,
        ]),
        ident('b', 'github', [
          ['handle', 'xquintanilla'],
          ['name', 'Xiomara Quintanilla'],
          ...extra,
        ]),
        { keyCounts },
      );
    const r = pair();
    expect(r.logit).toBeCloseTo(4.0, 6);
    expect(r.p).toBeCloseTo(0.98, 2);
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['handle_derived_from_name']);

    const withCity = pair([['location_city', 'Bogotá']]);
    expect(withCity.decision).toBe('auto');
  });

  it('common "jsmith" (n=40, ×0.47) 1.6 + "John Smith" 1.9 + city 0.7 → 0.67 review', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['handle', 'jsmith'],
        ['name', 'John Smith'],
        ['location_city', 'London'],
      ]),
      ident('b', 'github', [
        ['handle', 'jsmith'],
        ['name', 'John Smith'],
        ['location_city', 'London'],
      ]),
      {
        keyCounts: new Map([
          [keyId('handle_stem', 'jsmith'), 40],
          [keyId('name_key', 'john smith'), 40],
        ]),
      },
    );
    expect(r.p).toBeCloseTo(0.67, 2);
    expect(r.decision).toBe('review');
  });

  it('unique name only 4.0 → 0.62 review', () => {
    const r = scorePair(
      ident('a', 'slack', [['name', 'Xiomara Quintanilla']]),
      ident('b', 'github', [['name', 'Xiomara Quintanilla']]),
    );
    expect(r.p).toBeCloseTo(0.62, 2);
    expect(r.decision).toBe('review');
    expect(r.anchors).toEqual([]);
  });

  it('name 4.0 + corporate domain 2.0 → 0.92 but no anchor → review', () => {
    // Different mailboxes on the same corporate domain. The plan's arithmetic omits
    // the −0.5 email disagreement, so zero it to reproduce the example exactly.
    const cfg = {
      ...DEFAULT_SCORING,
      weights: { ...DEFAULT_SCORING.weights, email: { agree: 5.0, disagree: 0 } },
    };
    const a = ident('a', 'slack', [
      ['name', 'Xiomara Quintanilla'],
      ['email', 'xiomara@acme.com'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'Xiomara Quintanilla'],
      ['email', 'xq@acme.com'],
    ]);
    const r = scorePair(a, b, {}, cfg);
    expect(r.logit).toBeCloseTo(2.5, 6);
    expect(r.p).toBeCloseTo(0.92, 2);
    expect(r.p).toBeGreaterThanOrEqual(cfg.autoLinkThreshold);
    expect(r.anchors).toEqual([]);
    expect(r.decision).toBe('review');
    expect(r.forcedReview).toEqual(['no_anchor']);
    // With the default −0.5 the pair sits at 0.88: still review, still no anchor.
    const d = scorePair(a, b);
    expect(d.p).toBeCloseTo(0.88, 2);
    expect(d.decision).toBe('review');
  });

  it('name disagree −3.0 + avatar 4.0 → ignore', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Jane Doe'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
      ident('b', 'github', [
        ['name', 'Mary Jones'],
        ['avatar_hash', 'a1b2c3d4e5f60718'],
      ]),
    );
    expect(r.logit).toBeCloseTo(-2.5, 6);
    expect(r.p).toBeLessThan(0.15);
    expect(r.hardDisagree).toBe(true);
    expect(r.decision).toBe('ignore');
  });

  /**
   * One person may use different photographs on each service, Hamming 16–33
   * apart and nowhere near the far band. A −1.0
   * disagreement could push a pair scoring 0.66–0.76 on names and handles
   * below the review floor, where an operator cannot see it. A different
   * photograph must not evict either of the plan's review-band examples.
   */
  describe('a different photograph does not evict a review-band pair', () => {
    /** 20 bits apart: five hex nibbles of 0 against five of f. */
    const PHOTO_A = 'ffffffffffffffff';
    const PHOTO_B = 'fffffffffff00000';

    it('common handle stem + common name at 0.67 stays in review', () => {
      const r = scorePair(
        ident('a', 'slack', [
          ['handle', 'jsmith'],
          ['name', 'John Smith'],
          ['location_city', 'London'],
          ['avatar_hash', PHOTO_A],
          ['avatar_kind', 'photo'],
        ]),
        ident('b', 'github', [
          ['handle', 'jsmith'],
          ['name', 'John Smith'],
          ['location_city', 'London'],
          ['avatar_hash', PHOTO_B],
          ['avatar_kind', 'photo'],
        ]),
        {
          keyCounts: new Map([
            [keyId('handle_stem', 'jsmith'), 40],
            [keyId('name_key', 'john smith'), 40],
          ]),
        },
      );
      const avatar = r.signals.find((s) => s.signal === 'avatar');
      expect(avatar).toMatchObject({
        outcome: 'disagree',
        variant: 'different_photo',
        weight: 0,
      });
      expect(avatar?.evidence).toContain('avatar hamming 20');
      expect(r.p).toBeGreaterThanOrEqual(DEFAULT_SCORING.reviewThreshold);
      expect(r.decision).toBe('review');
    });

    it('name equal alone at 0.62 stays in review', () => {
      const r = scorePair(
        ident('a', 'slack', [
          ['name', 'Xiomara Quintanilla'],
          ['avatar_hash', PHOTO_A],
          ['avatar_kind', 'photo'],
        ]),
        ident('b', 'github', [
          ['name', 'Xiomara Quintanilla'],
          ['avatar_hash', PHOTO_B],
          ['avatar_kind', 'photo'],
        ]),
      );
      expect(r.p).toBeCloseTo(0.62, 2);
      expect(r.decision).toBe('review');
    });

    it('still auto-links on an agreeing photograph, and still needs one', () => {
      // The near band remains positive evidence of a shared photograph.
      const agree = scorePair(
        ident('a', 'slack', [
          ['name', 'Xiomara Quintanilla'],
          ['avatar_hash', PHOTO_A],
          ['avatar_kind', 'photo'],
        ]),
        ident('b', 'github', [
          ['name', 'Xiomara Quintanilla'],
          ['avatar_hash', 'fffffffffffffff0'],
          ['avatar_kind', 'photo'],
        ]),
      );
      expect(agree.anchors).toEqual(['avatar']);
      expect(agree.decision).toBe('auto');
    });
  });

  it('messy CSV row, same name, wrong email → 0.50 ignore', () => {
    const r = scorePair(
      ident('csv', 'csv', [
        ['name', 'Xiomara Quintanilla'],
        ['email', 'xiomara@oldjob.com'],
      ]),
      ident('sl', 'slack', [
        ['name', 'Xiomara Quintanilla'],
        ['email', 'xiomara@acme.com', { verified: true }],
      ]),
    );
    // name +4.0, email −0.5, domain −0.3 → −0.3 → 0.43; the plan's 0.50 omits the domain row.
    expect(r.tier).toBe('probabilistic');
    expect(r.p).toBeLessThan(0.6);
    expect(r.decision).toBe('ignore');
  });
});
