import { describe, expect, it } from 'vitest';
import { generate } from '../src/generate.js';
import { runHarness } from '../src/harness.js';

describe('CSV role-address stress controls', () => {
  it.each(['low', 'medium', 'high'] as const)(
    '%s: compares classified role addresses with an unclassified synthetic control',
    (noise) => {
      const fixture = generate({
        humans: 2000,
        seed: 7,
        noise,
        roleAddressRate: 0.1,
        headerDrift: true,
      });
      expect(fixture.csvHeaders).toEqual(['FULL-NAME', 'mail', 'Employer', 'Job title']);
      expect(fixture.csvRows.some((r) => r.email.startsWith('devrel@'))).toBe(true);
      // Model an unclassified shared address on a private copy of the fixture.
      // Never mutate the process-wide mailbox policy used by other tests.
      const unclassified = structuredClone(fixture);
      for (const identity of unclassified.identities) {
        for (const observation of identity.observations) {
          if (observation.field === 'email') {
            observation.value = observation.value.replace(/^devrel@/, 'unclassified-mailbox@');
            observation.valueNorm = observation.valueNorm.replace(
              /^devrel@/,
              'unclassified-mailbox@',
            );
          }
        }
      }
      for (const row of unclassified.csvRows)
        row.email = row.email.replace(/^devrel@/, 'unclassified-mailbox@');
      expect(unclassified.csvRows.some((row) => row.email.startsWith('devrel@'))).toBe(false);
      expect(
        unclassified.csvRows.some((row) => row.email.startsWith('unclassified-mailbox@')),
      ).toBe(true);
      const before = runHarness(unclassified, { sampleLimit: 0 });
      const after = runHarness(fixture, { sampleLimit: 0 });
      const numbers = (r: typeof after) => ({
        impureClusters: r.precision.impureClusters,
        impureIdentities: r.precision.impureIdentities,
        humansWronglyMerged: r.precision.humansWronglyMerged,
        oracleRecall: r.recall.oracle,
      });
      process.stdout.write(
        `${JSON.stringify({
          noise,
          population: 2000,
          roleAddressRate: 0.1,
          before: numbers(before),
          after: numbers(after),
        })}\n`,
      );
      expect(after.precision.impureClusters).toBeLessThan(before.precision.impureClusters);
      expect(after.precision.humansWronglyMerged).toBeLessThan(
        before.precision.humansWronglyMerged,
      );
      expect(after.csv.violations).toBe(0);
    },
  );
});

it('keeps unrelated mailbox users apart while linking a verified personal address', () => {
  // Independent labelled cases, not the generator's local part or the policy list.
  // A missing classification must produce a wrong merge; suppressing all email
  // links must lose the personal-address control.
  const fixture = generate({ humans: 1, seed: 7, noise: 'low' });
  fixture.identities = [];
  fixture.activity = [];
  fixture.truth = new Map();
  for (const local of ['devrel', 'info', 'support', 'team', 'ada']) {
    for (const source of ['csv', 'slack'] as const) {
      const id = `${local}-${source}`;
      const email = `${local}@${local}-example.test`;
      fixture.identities.push({
        id,
        sourceKind: source,
        connectionId: source,
        externalId: id,
        observations: [
          {
            id: `obs-${id}`,
            identityId: id,
            field: 'email',
            value: email,
            valueNorm: email,
            verified: source === 'slack',
            observedAt: '2026-09-14T00:00:00Z',
            ingestRunId: 'run',
          },
        ],
      });
      fixture.truth.set(id, local === 'ada' ? 'ada' : id);
    }
  }
  const result = runHarness(fixture, { seededNegatives: 0 });
  expect(result.precision.impureClusters).toBe(0);
  expect(result.precision.humansWronglyMerged).toBe(0);
  expect(result.autoLinks.byMethod['deterministic:verified_email']).toBe(1);
  expect(result.csv.autoLinks).toBe(1);
  expect(result.recall.autoOnly).toBe(1);
});
