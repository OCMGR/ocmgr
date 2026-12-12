/**
 * `DEFAULT_SCORING.historyLimit` against a population with a history.
 *
 * Observations are append-only, so an identity's `name` and `handle` lists grow
 * for the life of the account and every signal that reads them compares the two
 * sides pairwise. The committed fixture has one value per field, so it cannot
 * expose the cost: this file raises `historyChurn` to build the population the
 * cap exists for and asserts three things about it —
 *
 * 1. the cap does not change the *committed* fixture at all (that is
 *    `matcher.test.ts`'s job, and the first case here restates why: nothing in
 *    it carries more values than the cap keeps);
 * 2. on a churning population it cuts the scoring cost;
 * 3. an agreement on an old value is still found, as long as it is within K.
 */
import { DEFAULT_SCORING, type ScoringConfig, scorePair } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { generate } from '../src/generate.js';
import { runHarness } from '../src/harness.js';

const HUMANS = 600;
const SEED = 7;

const uncapped: ScoringConfig = {
  ...DEFAULT_SCORING,
  historyLimit: Number.POSITIVE_INFINITY,
};

describe('history limit', () => {
  it('leaves the committed fixture untouched: nothing in it has a history', () => {
    const fixture = generate({ humans: HUMANS, seed: SEED, noise: 'medium' });
    let most = 0;
    for (const i of fixture.identities) {
      for (const field of ['name', 'handle'] as const) {
        const distinct = new Set(
          i.observations.filter((o) => o.field === field).map((o) => o.value.trim()),
        );
        most = Math.max(most, distinct.size);
      }
    }
    expect(most).toBeLessThanOrEqual(DEFAULT_SCORING.historyLimit + 1);

    const capped = runHarness(fixture, { sampleLimit: 0 });
    const full = runHarness(fixture, { scoring: uncapped, sampleLimit: 0 });
    expect(capped.autoLinks.total).toBe(full.autoLinks.total);
    expect(capped.precision.value).toBe(full.precision.value);
    expect(capped.precision.impureClusters).toBe(full.precision.impureClusters);
    expect(capped.recall.oracle).toBe(full.recall.oracle);
    expect(capped.recall.autoOnly).toBe(full.recall.autoOnly);
    expect(capped.review.items).toBe(full.review.items);
  });

  it('cuts the cost on a population that changes its name every month', () => {
    const fixture = generate({
      humans: HUMANS,
      seed: SEED,
      noise: 'medium',
      rates: { historyChurn: 1, historyLength: 12 },
    });
    const names = fixture.identities
      .filter((i) => i.sourceKind !== 'csv')
      .map(
        (i) => new Set(i.observations.filter((o) => o.field === 'name').map((o) => o.value)).size,
      )
      .sort((a, b) => b - a);
    expect(names[0]).toBeGreaterThan(DEFAULT_SCORING.historyLimit + 1);

    const cappedMs = runHarness(fixture, { sampleLimit: 0 }).timings.score ?? 0;
    const fullMs = runHarness(fixture, { scoring: uncapped, sampleLimit: 0 }).timings.score ?? 0;
    // Timings are wall clock and noisy, so this asserts only the direction and
    // reports the size. On CI hardware the uncapped run is several times slower.
    process.stdout.write(
      `\n[history] score ${cappedMs}ms capped vs ${fullMs}ms uncapped ` +
        `(${(fullMs / Math.max(1, cappedMs)).toFixed(1)}×), ` +
        `most names on one identity ${names[0]}\n`,
    );
    expect(cappedMs).toBeLessThan(fullMs);
  });

  it('still finds an agreement on a value the other side has not caught up with', () => {
    const history = (values: string[]) =>
      values.map((value, i) => ({
        id: `o${i}`,
        identityId: 'a',
        field: 'name' as const,
        value,
        valueNorm: value.toLowerCase(),
        verified: false,
        observedAt: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 86_400_000).toISOString(),
        ingestRunId: 'run',
      }));

    // A has renamed three times since the name B still knows her by. That name
    // is the fourth-most-recent, so it is inside `historyLimit` (current + 3).
    const a = {
      id: 'a',
      connectionId: 'c',
      sourceKind: 'slack' as const,
      externalId: 'a',
      observations: [
        ...history(['Jane Okonkwo', 'Jane O.', 'Jane (she/her)', 'Jane Okonkwo-Bell']),
        {
          id: 'h',
          identityId: 'a',
          field: 'handle' as const,
          value: 'jokonkwo',
          valueNorm: 'jokonkwo',
          verified: false,
          observedAt: '2026-01-01T00:00:00Z',
          ingestRunId: 'run',
        },
      ],
    };
    const b = {
      id: 'b',
      connectionId: 'd',
      sourceKind: 'github' as const,
      externalId: 'jokonkwo',
      observations: [
        {
          id: 'n',
          identityId: 'b',
          field: 'name' as const,
          value: 'Jane Okonkwo',
          valueNorm: 'jane okonkwo',
          verified: false,
          observedAt: '2026-06-01T00:00:00Z',
          ingestRunId: 'run',
        },
        {
          id: 'h',
          identityId: 'b',
          field: 'handle' as const,
          value: 'jokonkwo',
          valueNorm: 'jokonkwo',
          verified: false,
          observedAt: '2026-06-01T00:00:00Z',
          ingestRunId: 'run',
        },
      ],
    };
    const name = (r: ReturnType<typeof scorePair>) =>
      r.signals.find((s) => s.signal === 'name') as { outcome: string; variant?: string };
    expect(name(scorePair(a, b))).toMatchObject({ outcome: 'agree', variant: 'equal' });

    // One more rename and that value falls out of the window: the cap is a real
    // trade, and this is the shape of what it costs.
    const older = {
      ...a,
      observations: [
        ...history(['Jane Okonkwo', 'Jane O.', 'Jane (she/her)', 'J. Okonkwo-Bell']),
        {
          id: 'x',
          identityId: 'a',
          field: 'name' as const,
          value: 'Jane Bell',
          valueNorm: 'jane bell',
          verified: false,
          observedAt: '2026-07-01T00:00:00Z',
          ingestRunId: 'run',
        },
      ],
    };
    expect(name(scorePair(older, b)).variant).not.toBe('equal');
    expect(name(scorePair(older, b, {}, uncapped))).toMatchObject({ variant: 'equal' });
  });
});
