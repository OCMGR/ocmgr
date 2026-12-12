/**
 * `scorePair(a, b)` and `scorePair(b, a)` must be the same decision.
 *
 * The matcher scores each unordered candidate pair once, in whichever order
 * blocking emits it, so a scorer that depends on that order makes the merge
 * depend on which identity has the smaller id. With more than one qualifying
 * value on a side, the winner — and with it the rarity key, the
 * `handle_derived_from_name` gate and the decision — must not depend on
 * iteration order.
 *
 * The property test uses small vocabularies so several handles, names and
 * addresses per identity collide often. Evidence strings are left out of the
 * comparison on purpose: `name "x" = "y"` is written from the left-hand side
 * and is allowed to read the other way round.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys, keyId } from '../../src/blocking.js';
import { DEFAULT_SCORING, type ScoringContext, scorePair } from '../../src/score.js';
import type { Identity, Observation, ObservationField, SourceKind } from '../../src/types.js';

type Spec = [field: ObservationField, value: string, opts?: { verified?: boolean; at?: string }];

function identity(
  id: string,
  source: SourceKind,
  obs: Spec[],
  extra: { connectionId?: string; externalId?: string; populationKey?: string } = {},
): Identity {
  const observations: Observation[] = obs.map(([field, value, o], i) => ({
    id: `${id}-${i}`,
    identityId: id,
    field,
    value,
    valueNorm: value.toLowerCase(),
    verified: o?.verified ?? false,
    observedAt: o?.at ?? `2026-01-${String(1 + i).padStart(2, '0')}T00:00:00Z`,
    ingestRunId: 'r',
  }));
  return {
    id,
    connectionId: extra.connectionId ?? `conn-${source}`,
    sourceKind: source,
    externalId: extra.externalId ?? id,
    ...(extra.populationKey !== undefined ? { populationKey: extra.populationKey } : {}),
    observations,
  };
}

/** Everything a decision is made of, in a form that does not care which side is `a`. */
function decisionOf(r: ReturnType<typeof scorePair>) {
  return {
    p: r.p.toFixed(9),
    decision: r.decision,
    tier: r.tier,
    rule: r.rule,
    forcedReview: [...r.forcedReview].sort(),
    anchors: [...r.anchors].sort(),
    hardDisagree: r.hardDisagree,
    signals: r.signals
      .map(
        (s) =>
          `${s.signal}:${s.outcome}:${s.variant ?? ''}:${s.weight.toFixed(6)}:${s.anchor}:${s.rarityN ?? ''}`,
      )
      .sort(),
  };
}

function bothWays(a: Identity, b: Identity, ctx: ScoringContext = {}) {
  const swapped: ScoringContext = { ...ctx };
  if (ctx.clusterSizeA !== undefined) swapped.clusterSizeB = ctx.clusterSizeA;
  else delete swapped.clusterSizeB;
  if (ctx.clusterSizeB !== undefined) swapped.clusterSizeA = ctx.clusterSizeB;
  else delete swapped.clusterSizeA;
  return { ab: scorePair(a, b, ctx), ba: scorePair(b, a, swapped) };
}

describe('scorePair is symmetric', () => {
  it('picks the same handle pair either way round when two stems are equal', () => {
    // `jsmith` is John Smith's initial+last; `coder` is not. Which of the two
    // equal stems the row is built on decides the review gate.
    const a = identity('a', 'github', [
      ['handle', 'jsmith'],
      ['handle', 'coder42'],
      ['name', 'John Smith'],
    ]);
    const b = identity('b', 'slack', [
      ['handle', 'coder'],
      ['handle', 'jsmith7'],
      ['name', 'John Smith'],
    ]);
    const keyCounts = new Map([
      [keyId('handle_stem', 'jsmith'), 30],
      [keyId('handle_stem', 'coder'), 1],
    ]);
    for (const ctx of [{}, { keyCounts }]) {
      const { ab, ba } = bothWays(a, b, ctx);
      expect(decisionOf(ab)).toEqual(decisionOf(ba));
    }
    // When an equal stem can be read as the name restated or as something
    // independent, the conservative reading wins:
    // the pair goes to a person both ways round, whichever stem is rarer.
    for (const ctx of [{}, { keyCounts }]) {
      const { ab, ba } = bothWays(a, b, ctx);
      for (const r of [ab, ba]) {
        expect(r.signals.find((s) => s.signal === 'handle')?.evidence[0]).toBe(
          'handle stem jsmith on both',
        );
        // With no rarity the score clears the auto line and the gate is what
        // holds it; with `jsmith` common the score alone stays below it.
        if (r.p >= DEFAULT_SCORING.autoLinkThreshold)
          expect(r.forcedReview).toContain('handle_derived_from_name');
        expect(r.decision).toBe('review');
      }
    }
  });

  it('picks the same email local part either way round', () => {
    const a = identity('a', 'github', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['email', 'coder@gmail.com'],
    ]);
    const b = identity('b', 'slack', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['handle', 'coder'],
      ['email', 'jsmith@gmail.com'],
    ]);
    const { ab, ba } = bothWays(a, b);
    expect(decisionOf(ab)).toEqual(decisionOf(ba));
  });

  it('picks the same equal name, and so the same rarity key, either way round', () => {
    const a = identity('a', 'github', [
      ['name', 'Bob Ray'],
      ['name', 'Robert Ray'],
      ['handle', 'rray'],
    ]);
    const b = identity('b', 'slack', [
      ['name', 'Robert Ray'],
      ['name', 'Bob Ray'],
      ['handle', 'rray'],
    ]);
    const keyCounts = new Map([
      [keyId('name_key', 'bob ray'), 1],
      [keyId('name_key', 'ray robert'), 60],
    ]);
    const { ab, ba } = bothWays(a, b, { keyCounts });
    expect(decisionOf(ab)).toEqual(decisionOf(ba));
  });

  it('picks the same similar name either way round', () => {
    const a = identity('a', 'github', [
      ['name', 'John'],
      ['name', 'J Smith'],
    ]);
    const b = identity('b', 'discourse', [
      ['name', 'Johnny Smith'],
      ['name', 'John Smith'],
    ]);
    const keyCounts = new Map([
      [keyId('name_key', 'john'), 1],
      [keyId('name_key', 'j smith'), 1],
      [keyId('name_key', 'johnny smith'), 1],
      [keyId('name_key', 'john smith'), 900],
    ]);
    const { ab, ba } = bothWays(a, b, { keyCounts });
    expect(decisionOf(ab)).toEqual(decisionOf(ba));
  });

  it('holds over the bug-sweep fuzzer’s generator', () => {
    let seed = 1;
    const rnd = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const vocab: Partial<Record<ObservationField, readonly string[]>> = {
      name: [
        'John Smith',
        'Smith John',
        'Jon Smith',
        'J Smith',
        'Johnny Smith',
        'Ann Lee',
        'Bob Ray',
        'Robert Ray',
        'John',
        'Smith',
        'José Smith',
        'Jose Smith',
        'Dr John Smith',
        'John Smith Jr',
      ],
      handle: [
        'jsmith',
        'jsmith2',
        'jsmith42',
        'johnsmith',
        'smithj',
        'coder',
        'coder42',
        'jsmithdev',
        'thejsmith',
        'annlee',
        'bob',
        'js',
        'JSmith',
        'j_smith',
        'smith',
        'rray',
      ],
      email: [
        'john@acme.com',
        'jsmith@acme.com',
        'john.smith@gmail.com',
        'coder@acme.com',
        'ann@other.org',
        'info@acme.com',
        'JOHN@ACME.COM',
        'coder@gmail.com',
      ],
      url: [
        'https://github.com/jsmith',
        'https://twitter.com/jsmith',
        'https://jsmith.dev',
        'github.com/coder',
      ],
      avatar_hash: [
        'ffffffffffffffff',
        'fffffffffffffff0',
        'ffffffff0000ffff',
        '0000000000000000',
        'FFFFFFFFFFFFFFFF',
      ],
      avatar_kind: ['photo', 'default', 'photo'],
      location_city: ['London', 'london', 'Paris', '🇬🇧', ''],
      location_country: ['UK', 'uk', 'France', '-'],
      company: ['Acme', 'Acme Inc', 'Other'],
      joined_at: ['2024-01-01T00:00:00Z', '2024-01-05T00:00:00Z', '2024-03-01T00:00:00Z'],
      xref: ['github:jsmith', 'twitter:jsmith', 'github:coder'],
    };
    vocab.commit_email = vocab.email ?? [];
    vocab.profile_url = vocab.url ?? [];
    const fields = Object.keys(vocab) as ObservationField[];
    const kinds: SourceKind[] = ['slack', 'github', 'discourse', 'csv', 'generic'];
    const gen = (id: string): Identity => {
      const obs: Spec[] = [];
      const n = 1 + Math.floor(rnd() * 8);
      for (let i = 0; i < n; i += 1) {
        const field = pick(fields);
        obs.push([
          field,
          pick(vocab[field] as readonly string[]),
          {
            verified: rnd() < 0.5,
            at: pick(['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-03-01T00:00:00Z']),
          },
        ]);
      }
      const populationKey = pick([undefined, 'slack:T1', 'slack:T2']);
      return identity(id, pick(kinds), obs, {
        connectionId: pick(['c1', 'c2']),
        externalId: pick(['U1', 'U2', id]),
        ...(populationKey !== undefined ? { populationKey } : {}),
      });
    };

    const asymmetric: string[] = [];
    for (let t = 0; t < 20_000; t += 1) {
      const a = gen('a');
      const b = gen('b');
      const keyCounts = new Map<string, number>();
      for (const k of [...blockingKeys(a), ...blockingKeys(b)])
        keyCounts.set(keyId(k.kind, k.value), 1 + Math.floor(rnd() * 40));
      const ctx: ScoringContext = {
        keyCounts,
        clusterSizeA: 1 + Math.floor(rnd() * 5),
        clusterSizeB: 1 + Math.floor(rnd() * 5),
      };
      const { ab, ba } = bothWays(a, b, ctx);
      const x = JSON.stringify(decisionOf(ab));
      const y = JSON.stringify(decisionOf(ba));
      if (x !== y && asymmetric.length < 3) {
        asymmetric.push(
          `${JSON.stringify(a.observations.map((o) => [o.field, o.value]))} vs ` +
            `${JSON.stringify(b.observations.map((o) => [o.field, o.value]))}\n  ${x}\n  ${y}`,
        );
      }
    }
    expect(asymmetric).toEqual([]);
    // 40k scorePair calls: about a second alone, several under a parallel run
    // or a slow CI runner.
  }, 60_000);
});
