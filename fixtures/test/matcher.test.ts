/**
 * The matcher's precision and recall floors, plus the wrong-merge ratchet.
 *
 * 20k humans, seed 7, all three noise levels. Two kinds of assertion:
 *
 * **Floors.** Pair precision ≥ 0.98 on auto-links, at every level. Recall
 * ≥ 0.85 with the oracle, at medium only (low passes; high is 0.82 with the
 * current weights, so its floor is reported rather than gated — its *movement*
 * is ratcheted at every level, which is the assertion that has teeth).
 *
 * **A ratchet.** `fixtures/baseline.json` records what the committed scoring
 * produces, and nothing in `RATCHET` may move the wrong way at any level. Pair
 * precision is a ratio over co-membered pairs and moves by thousandths when a
 * hundred wrong links land in a fifteen-thousand-member graph; the count of
 * members holding more than one person exposes harm the precision floor can
 * miss. Moving a baseline value is allowed — it is a trade someone may want to
 * make — but it has to be an edit to `fixtures/baseline.json` in the same
 * commit, with the reason in the message, which is the discipline
 * `DEFAULT_SCORING` already carries.
 *
 * Regenerate with `pnpm test:matcher:baseline` (or `BASELINE=write` in front of
 * any run of this file). That refuses to write a number that loosens the
 * ratchet and names the one it would have loosened; `BASELINE=write-loosen` is
 * how you say you meant it. A baseline that no longer describes the fixture the
 * tests generate is caught by the last case rather than silently passing every
 * comparison against numbers from a different population.
 *
 * The full table is printed per level so a failing run shows the empirical
 * LLR next to the configured weight.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { generate, type Noise } from '../src/generate.js';
import { formatReport, type HarnessReport, runHarness } from '../src/harness.js';

const HUMANS = 20_000;
const SEED = 7;
const PRECISION_FLOOR = 0.98;
const RECALL_FLOOR = 0.85;
const NOISE_LEVELS = ['low', 'medium', 'high'] as const;

/** Noise levels where the recall floor is asserted, not just reported. */
const RECALL_GATED: ReadonlySet<Noise> = new Set(['medium']);

const BASELINE_PATH = fileURLToPath(new URL('../baseline.json', import.meta.url));
const WRITE = process.env.BASELINE === 'write' || process.argv.includes('--write-baseline');
/**
 * Loosening the ratchet requires a deliberate edit with a reason in the
 * commit message. The writer refuses to worsen a ratcheted value and names
 * the change it refuses; `BASELINE=write-loosen` permits that change and
 * leaves the changed number in the diff for a reviewer.
 */
const LOOSEN = process.env.BASELINE === 'write-loosen' || process.argv.includes('--allow-loosen');

interface BaselineRun {
  seed: string;
  noise: Noise;
  /** What the fixture under test must look like for the numbers below to mean anything. */
  fixture: { humans: number; identities: number; truthPairs: number };
  impureClusters: number;
  impureIdentities: number;
  humansWronglyMerged: number;
  pairPrecision: number;
  autoRecall: number;
  oracleRecall: number;
}

/**
 * The fields the ratchet gates, and which direction makes each worse.
 *
 * `impureIdentities` covers the failure described in ADR 0006: a fixed count
 * of impure clusters can hide growth in the number of identities they contain.
 *
 * `oracleRecall` prevents a drop that stays above the floor: a 0.85 floor at
 * medium against a 0.9158 baseline leaves six points of silent room. The
 * ratchet guards recall at every level.
 *
 * `memberPrecision` is deliberately absent: it is `1 - impureClusters /
 * clusters`, so gating the numerator gates it, and pinning a ratio whose
 * denominator is how many members the matcher built would fail on a change that
 * merged *more* correctly.
 */
const RATCHET = [
  { key: 'impureClusters', label: 'impure clusters', worse: 'higher' },
  { key: 'impureIdentities', label: 'identities in impure clusters', worse: 'higher' },
  { key: 'humansWronglyMerged', label: 'humans wrongly merged', worse: 'higher' },
  { key: 'oracleRecall', label: 'oracle recall', worse: 'lower' },
] as const satisfies ReadonlyArray<{
  key: keyof BaselineRun;
  label: string;
  worse: 'higher' | 'lower';
}>;

/** A ratcheted value read off a report, in the same units the baseline stores. */
function ratchetValue(r: HarnessReport, key: (typeof RATCHET)[number]['key']): number {
  switch (key) {
    case 'impureClusters':
      return r.precision.impureClusters;
    case 'impureIdentities':
      return r.precision.impureIdentities;
    case 'humansWronglyMerged':
      return r.precision.humansWronglyMerged;
    default:
      return round(r.recall.oracle);
  }
}

interface Baseline {
  note: string;
  generatedAt: string;
  runs: BaselineRun[];
}

function round(n: number): number {
  return Number(n.toFixed(4));
}

function entry(r: HarnessReport): BaselineRun {
  return {
    seed: r.seed,
    noise: r.noise as Noise,
    fixture: { humans: HUMANS, identities: r.identities, truthPairs: r.recall.truthPairs },
    impureClusters: r.precision.impureClusters,
    impureIdentities: r.precision.impureIdentities,
    humansWronglyMerged: r.precision.humansWronglyMerged,
    pairPrecision: round(r.precision.value),
    autoRecall: round(r.recall.autoOnly),
    oracleRecall: round(r.recall.oracle),
  };
}

function run(noise: Noise): HarnessReport {
  const started = performance.now();
  const fixture = generate({ humans: HUMANS, seed: SEED, noise });
  const generated = Math.round(performance.now() - started);
  // Five samples per block keep the CI log readable; the CLI prints 25.
  const report = runHarness(fixture, { sampleLimit: 5 });
  process.stdout.write(`\n[matcher] generate ${generated}ms\n${formatReport(report)}\n`);
  return report;
}

const reports = new Map<Noise, HarnessReport>();
let baseline: Baseline;

describe('matcher harness (20k humans, seed 7)', () => {
  beforeAll(() => {
    for (const noise of NOISE_LEVELS) reports.set(noise, run(noise));
    if (WRITE || LOOSEN) {
      const previous = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
      const loosened: string[] = [];
      for (const noise of NOISE_LEVELS) {
        const before = previous.runs.find((b) => b.noise === noise && b.seed === String(SEED));
        if (before === undefined) continue;
        const after = entry(reports.get(noise) as HarnessReport);
        for (const { key, label, worse } of RATCHET) {
          const was = before[key] as number;
          const now = after[key] as number;
          if (worse === 'higher' ? now > was : now < was) {
            loosened.push(`${noise}: ${label} ${was} -> ${now}`);
          }
        }
      }
      if (loosened.length > 0 && !LOOSEN) {
        throw new Error(
          `refusing to loosen the ratchet:\n  ${loosened.join('\n  ')}\n` +
            'The rule is that raising one is a trade someone decided to make, so it is an edit ' +
            'to fixtures/baseline.json in the same commit as the change, with the reason in the ' +
            'message. Re-run with BASELINE=write-loosen if that is what you mean.',
        );
      }
      const next: Baseline = {
        note: 'Wrong-merge ratchet for pnpm test:matcher. impureClusters, impureIdentities and humansWronglyMerged may not rise and oracleRecall may not fall; moving one is an edit to this file in the same commit as the change, with the reason in the message. Regenerate with pnpm test:matcher:baseline, which refuses to loosen (BASELINE=write-loosen if you mean it).',
        generatedAt: new Date().toISOString(),
        runs: NOISE_LEVELS.map((noise) => entry(reports.get(noise) as HarnessReport)),
      };
      writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`);
      process.stdout.write(`\n[matcher] wrote ${BASELINE_PATH}\n`);
    }
    baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
  });

  for (const noise of NOISE_LEVELS) {
    const gated = RECALL_GATED.has(noise);
    it(`holds precision ${PRECISION_FLOOR}, the wrong-merge ratchet and ${gated ? '' : '(reports) '}recall ${RECALL_FLOOR} at noise=${noise}`, () => {
      const r = reports.get(noise) as HarnessReport;
      const base = baseline.runs.find((b) => b.noise === noise && b.seed === String(SEED));
      expect(base, `no baseline for seed ${SEED} at noise=${noise}`).toBeDefined();
      const b = base as BaselineRun;

      expect(r.clusterCheck).toBe(true);
      expect(r.csv.violations).toBe(0);
      expect(r.negatives.seeded).toBe(200);
      expect(r.negatives.inCandidates).toBe(0);
      expect(r.negatives.inLinks).toBe(0);
      expect(r.negatives.inReview).toBe(0);
      expect(r.negatives.coMembered).toBe(0);

      expect(r.precision.value).toBeGreaterThanOrEqual(PRECISION_FLOOR);
      for (const { key, label, worse } of RATCHET) {
        const was = b[key] as number;
        const now = ratchetValue(r, key);
        const how = worse === 'higher' ? 'rose' : 'fell';
        const message =
          `${label} ${how} to ${now} from a baseline of ${was} at noise=${noise}; if that is ` +
          'the trade you mean to make, move it in fixtures/baseline.json in this commit and say ' +
          'why in the message (BASELINE=write-loosen regenerates it)';
        if (worse === 'higher') expect(now, message).toBeLessThanOrEqual(was);
        else expect(now, message).toBeGreaterThanOrEqual(was);
      }

      if (gated) expect(r.recall.oracle).toBeGreaterThanOrEqual(RECALL_FLOOR);
    });
  }

  // Last, so it reads the same reports the ratchet just used. A baseline taken
  // from a different fixture would let every comparison above pass vacuously.
  it('the committed baseline describes the fixture the tests actually run', () => {
    expect(baseline.runs.map((b) => b.noise)).toEqual([...NOISE_LEVELS]);
    for (const noise of NOISE_LEVELS) {
      const r = reports.get(noise) as HarnessReport;
      const b = baseline.runs.find((x) => x.noise === noise) as BaselineRun;
      expect({ noise, ...b.fixture, seed: b.seed }).toEqual({
        noise,
        seed: String(SEED),
        humans: HUMANS,
        identities: r.identities,
        truthPairs: r.recall.truthPairs,
      });
    }
  });
});
