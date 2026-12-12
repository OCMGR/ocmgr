import { describe, expect, it } from 'vitest';
import { blockingKeys, candidatePairs, keyId } from '../../src/blocking.js';
import { DEFAULT_SCORING, scorePair } from '../../src/score.js';
import type { Identity } from '../../src/types.js';
import { ident, type ObsSpec } from '../helpers.js';

const guard = 'xref: unverified_one_sided_claim';
const photo: ObsSpec = ['avatar_hash', 'a1b2c3d4e5f60718'];
const name: ObsSpec = ['name', 'Xiomara Quintanilla'];
const target = (extra: ObsSpec[] = []) =>
  ident('target', 'github', [['profile_url', 'https://github.com/fixture-owner'], ...extra]);
const claimant = (extra: ObsSpec[] = []) =>
  ident('claimant', 'slack', [['xref', 'github:fixture-owner'], ...extra]);
const bothOrders = (a: Identity, b: Identity) => [scorePair(a, b), scorePair(b, a)];

describe('profile cross-reference corroboration', () => {
  it.each(['xref', 'url'] as const)(
    'sends a one-sided Slack %s claim to review with evidence',
    (field) => {
      const a = ident('claimant', 'slack', [
        [field, field === 'xref' ? 'github:fixture-owner' : 'https://github.com/fixture-owner'],
        ['name', 'Different Person'],
      ]);
      const b = target([name]);
      expect(candidatePairs([a, b], [...blockingKeys(a), ...blockingKeys(b)]).pairs).toHaveLength(
        1,
      );
      for (const result of bothOrders(a, b)) {
        expect(result).toMatchObject({ tier: 'probabilistic', decision: 'review' });
        expect(result.p).toBeLessThan(DEFAULT_SCORING.reviewThreshold);
        expect(result.guards).toContain(guard);
        expect(result.anchors).not.toContain('xref');
        expect(result.signals).toContainEqual(
          expect.objectContaining({
            signal: 'xref',
            outcome: 'agree',
            weight: DEFAULT_SCORING.weights.xref.agree,
            variant: 'unverified_one_sided_claim',
            anchor: false,
          }),
        );
        expect(result.evidence.join(' ')).toContain('github:fixture-owner');
        expect(result.evidence.join(' ')).toContain('a person must decide');
      }
    },
  );

  it('does not let weak agreements or a handle anchor promote a claim above the auto threshold', () => {
    const weak: ObsSpec[] = [
      name,
      ['handle', 'quiet-lobster'],
      ['company', 'Example'],
      ['location_city', 'London'],
    ];
    for (const result of bothOrders(claimant(weak), target(weak))) {
      expect(result.p).toBeGreaterThan(DEFAULT_SCORING.autoLinkThreshold);
      expect(result.decision).toBe('review');
      expect(result.forcedReview).toContain('xref_unverified_one_sided_claim');
    }
  });

  it('preserves verified ownership as a pinned deterministic link', () => {
    const verified = ident('claimant', 'slack', [
      ['xref', 'github:fixture-owner', { verified: true }],
    ]);
    for (const result of bothOrders(verified, target())) {
      expect(result).toMatchObject({
        tier: 'deterministic',
        rule: 'self_verified',
        decision: 'auto',
        pinned: true,
      });
    }
  });

  it('accepts reciprocal profile claims without inventing verification', () => {
    const a = claimant([['profile_url', 'https://community.example.test/u/claimant']]);
    const b = target([['url', 'https://community.example.test/u/claimant']]);
    for (const result of bothOrders(a, b)) {
      expect(result).toMatchObject({
        tier: 'deterministic',
        rule: 'xref',
        decision: 'auto',
        pinned: false,
      });
      expect(result.evidence.join(' ')).toContain('mutual profile references');
    }
  });

  it('does not treat a mention as a reciprocal claim', () => {
    const a = claimant([['profile_url', 'https://community.example.test/u/claimant']]);
    const b = target([['xref_mention', 'site:community.example.test/u/claimant']]);
    for (const result of bothOrders(a, b)) expect(result.decision).toBe('review');
  });

  it('keeps verified email equality deterministic', () => {
    const email: ObsSpec = ['email', 'fixture-person@example.test', { verified: true }];
    for (const result of bothOrders(claimant([email]), target([email]))) {
      expect(result).toMatchObject({
        tier: 'deterministic',
        rule: 'verified_email',
        decision: 'auto',
      });
    }
  });

  it.each([
    ['fixture-person@example.test', 'auto'],
    ['support@example.test', 'review'],
  ] as const)(
    'requires a guarded verified email when corroborating a same-source claim with %s',
    (address, decision) => {
      const email: ObsSpec = ['email', address, { verified: true }];
      const a = ident('a', 'slack', [email, ['xref', 'site:community.example.test/u/b']]);
      const b = ident('b', 'slack', [email, ['profile_url', 'https://community.example.test/u/b']]);
      for (const result of bothOrders(a, b)) {
        expect(result.decision).toBe(decision);
        if (decision === 'auto') expect(result.rule).toBe('xref');
        else expect(result.guards).toContain(guard);
      }
    },
  );

  it('requires a sufficiently rare full name even beside a near photo', () => {
    const a = claimant([name, photo]);
    const b = target([name, photo]);
    const keyCounts = new Map(
      blockingKeys(a)
        .filter((k) => k.kind === 'name_key')
        .map((k) => [keyId(k.kind, k.value), 100]),
    );
    for (const [left, right] of [
      [a, b],
      [b, a],
    ] as const) {
      const result = scorePair(left, right, { keyCounts });
      expect(result.decision).toBe('review');
      expect(result.guards).toContain(guard);
    }
  });

  it('accepts a strong full name plus near photo, with the corroboration in the evidence', () => {
    for (const result of bothOrders(claimant([name, photo]), target([name, photo]))) {
      expect(result).toMatchObject({ tier: 'deterministic', rule: 'xref', decision: 'auto' });
      expect(result.evidence.join(' ')).toContain('avatar hamming 0');
      expect(result.evidence.join(' ')).toContain('Xiomara Quintanilla');
    }
  });

  it.each([
    ['name alone', [name], [name]],
    ['photo alone', [photo], [photo]],
    ['single-token name', [['name', 'Xiomara'], photo], [['name', 'Xiomara'], photo]],
    ['different photo', [name, photo], [name, ['avatar_hash', 'ffffffffffffffff']]],
    ['far photo band', [name, photo], [name, ['avatar_hash', 'a1b2c3d4e5f607e7']]],
    ['logo', [name, photo, ['avatar_kind', 'logo']], [name, photo]],
    [
      'shared URL alone',
      [['url', 'https://fixture-person.example.test']],
      [['url', 'https://fixture-person.example.test']],
    ],
    [
      'unverified email',
      [['email', 'fixture-person@example.test']],
      [['email', 'fixture-person@example.test']],
    ],
  ] satisfies [string, ObsSpec[], ObsSpec[]][])(
    'does not count %s as sufficient corroboration',
    (_label, left, right) => {
      for (const result of bothOrders(claimant(left), target(right))) {
        expect(result.decision).toBe('review');
        expect(result.guards).toContain(guard);
      }
    },
  );

  it('does not use an uncorroborated ambiguous target as an anchor', () => {
    const result = scorePair(claimant([name]), target([name]), {
      keyCounts: new Map([[keyId('url', 'claim:github:fixture-owner'), 3]]),
    });
    expect(result.decision).toBe('review');
    expect(result.anchors).not.toContain('xref');
  });

  it('retains the target-popularity guard for corroborated claims', () => {
    const result = scorePair(claimant([name, photo]), target([name, photo]), {
      keyCounts: new Map([[keyId('url', 'claim:github:fixture-owner'), 3]]),
    });
    expect(result.tier).toBe('probabilistic');
    expect(result.guards).toContain('xref: ambiguous_target_n=3');
  });

  it('cannot rescue numbered siblings or supply a same-source waiver family', () => {
    const a = ident('a', 'slack', [
      name,
      ['handle', 'xquintanilla'],
      ['xref', 'site:community.example.test/u/b'],
    ]);
    const b = ident('b', 'slack', [
      name,
      ['handle', 'xquintanilla2'],
      ['profile_url', 'https://community.example.test/u/b'],
    ]);
    for (const result of bothOrders(a, b)) {
      expect(result.decision).toBe('review');
      expect(result.forcedReview).toContain('numbered_handle_sibling');
      expect(result.signals).toContainEqual(
        expect.objectContaining({ signal: 'numbered_handle_sibling', outcome: 'disagree' }),
      );
      expect(result.gate.join(' ')).not.toContain('same_source_waived_by_two_anchors');
    }
  });
});
