import { describe, expect, it } from 'vitest';
import { auc, calibrationReport, type EvalRow } from '../src/calibration.js';
import { createFakeJudgment, FAKE_ENV, FakeProviderNotPermittedError } from '../src/fake.js';
import { PAIR_INSTRUCTIONS, PairSubject, pairQuestion, pairStateHash } from '../src/pair.js';

const row = (probability: number | null, same: boolean, autoLink = false): EvalRow => ({
  probability,
  same,
  autoLink,
});

describe('the calibration report', () => {
  it('buckets by probability and reports the share of same-person pairs in each', () => {
    const report = calibrationReport({
      source: 'decisions',
      provider: 'jev',
      model: 'jev-1.13.0',
      rows: [row(0.05, false), row(0.15, false), row(0.15, true), row(0.95, true), row(1, true)],
    });
    expect(report.buckets).toHaveLength(10);
    expect(report.buckets[0]).toEqual({ from: 0, to: 0.1, pairs: 1, same: 0, sameRate: 0 });
    expect(report.buckets[1]).toEqual({ from: 0.1, to: 0.2, pairs: 2, same: 1, sameRate: 0.5 });
    // The top bucket is closed, so a probability of exactly 1 has a home.
    expect(report.buckets[9]).toEqual({ from: 0.9, to: 1, pairs: 2, same: 2, sameRate: 1 });
    expect(report.buckets[2]).toEqual({ from: 0.2, to: 0.3, pairs: 0, same: 0, sameRate: null });
    expect(report.labels).toEqual({ same: 3, different: 2 });
  });

  it('leaves an unjudged pair out of every judged number and says how many', () => {
    const report = calibrationReport({
      source: 'decisions',
      provider: 'jev',
      model: 'm',
      rows: [row(null, true), row(0.9, true)],
    });
    expect(report.pairs).toBe(2);
    expect(report.judged).toBe(1);
    expect(report.buckets.reduce((n, b) => n + b.pairs, 0)).toBe(1);
  });

  it('scores a perfect ranking at AUC 1 and a coin at 0.5', () => {
    expect(
      auc([
        { probability: 0.9, same: true },
        { probability: 0.1, same: false },
      ]),
    ).toBe(1);
    expect(
      auc([
        { probability: 0.5, same: true },
        { probability: 0.5, same: false },
      ]),
    ).toBe(0.5);
    expect(auc([{ probability: 0.9, same: true }])).toBeNull();
  });

  it('shows what the gate, the assist and the model alone would each have done', () => {
    const report = calibrationReport({
      source: 'fixture',
      provider: 'fake',
      model: 'fake-0',
      rows: [
        row(0.95, true, true), // gate links it, model agrees: right
        row(0.2, false, true), // gate links it, model disagrees: the veto case
        row(0.95, false, false), // model alone would link a wrong pair
        row(0.95, true, false), // the assist can never reach this one
      ],
      thresholds: [0.9],
    });
    expect(report.gate).toMatchObject({ links: 2, truePositives: 1, precision: 0.5 });
    const at = report.thresholds[0];
    expect(at?.assist).toMatchObject({ links: 1, truePositives: 1, precision: 1, recall: 0.5 });
    expect(at?.alone).toMatchObject({ links: 3, truePositives: 2, falsePositives: 1 });
  });

  it('is a report and says so', () => {
    const report = calibrationReport({
      source: 'decisions',
      provider: 'jev',
      model: 'm',
      rows: [],
    });
    expect(report.note).toContain('nothing in this release acts on a judgment');
    expect(report.auc).toBeNull();
    expect(report.brier).toBeNull();
  });
});

describe('the pair question', () => {
  const subject = PairSubject.parse({
    a: { source: 'slack', handle: 'ada', display_name: 'Ada L' },
    b: { source: 'github', handle: 'ada', email_domain: 'acme.io' },
    breakdown: [{ signal: 'handle', outcome: 'agree', variant: 'equal' }],
  });

  it('asks one closed Noul that names its candidate and allows "cannot tell"', () => {
    const question = pairQuestion('p3');
    expect(question.type).toBe('noul');
    expect(question.instructions).toContain('Candidate "p3"');
    expect(question.instructions).toContain('near 0.5');
    expect(question.criteria).toMatchObject({ false: expect.stringContaining('cannot tell') });
  });

  it('hashes the evidence, not the key order', () => {
    const reordered = PairSubject.parse({
      breakdown: [{ outcome: 'agree', signal: 'handle', variant: 'equal' }],
      b: { email_domain: 'acme.io', source: 'github', handle: 'ada' },
      a: { display_name: 'Ada L', handle: 'ada', source: 'slack' },
    });
    expect(pairStateHash(reordered)).toBe(pairStateHash(subject));
    expect(pairStateHash(subject, `${PAIR_INSTRUCTIONS} (reworded)`)).not.toBe(
      pairStateHash(subject),
    );
  });

  it('refuses a field the state may not carry', () => {
    expect(() =>
      PairSubject.parse({
        a: { source: 'slack', email: 'ada@acme.io' },
        b: { source: 'g' },
        breakdown: [],
      }),
    ).toThrow();
    expect(() =>
      PairSubject.parse({
        a: { source: 'slack', avatar_url: 'https://x/y.png' },
        b: { source: 'g' },
        breakdown: [],
      }),
    ).toThrow();
  });
});

describe('the fake provider', () => {
  it('does not exist without its environment guard', () => {
    expect(() => createFakeJudgment({ env: {} })).toThrow(FakeProviderNotPermittedError);
    expect(() => createFakeJudgment({ env: { [FAKE_ENV]: 'yes' } })).toThrow('test double');
  });

  it('is deterministic, and reads the evidence rather than guessing', async () => {
    const provider = createFakeJudgment({ env: { [FAKE_ENV]: '1' } });
    const state = {
      candidates: [
        {
          id: 'p0',
          breakdown: [
            { signal: 'email', outcome: 'agree' },
            { signal: 'handle', outcome: 'agree' },
          ],
        },
        { id: 'p1', breakdown: [{ signal: 'name', outcome: 'disagree' }] },
      ],
    };
    const first = await provider.ask(state, [pairQuestion('p0'), pairQuestion('p1')]);
    const again = await provider.ask(state, [pairQuestion('p0'), pairQuestion('p1')]);
    expect(first).toEqual(again);
    expect(first.answers.p0?.probability).toBeGreaterThan(first.answers.p1?.probability ?? 1);
  });
});
