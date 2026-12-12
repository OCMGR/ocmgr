/**
 * Calibration arithmetic: is this model's probability worth anything here?
 *
 * Provider confidence needs calibration before it can inform decisions. This
 * report takes labelled pairs — a human's `merge` / `not_same`, or the
 * fixture's ground truth — with the probability the provider returned and
 * whether the matcher's own gate would have auto-linked them, and reports:
 *
 * - a **calibration table**: ten buckets of probability, how many pairs landed
 *   in each and what share of them really were one person. A calibrated model
 *   puts about 0.7 of the truth in the 0.7 bucket;
 * - **AUC**, which says whether the ranking is any good even when the numbers
 *   are miscalibrated, and **Brier**, which says whether the numbers themselves
 *   are;
 * - what the auto-link gate would have done at each threshold **with the
 *   provider's yes required beside it**, and what the provider would have done
 *   **alone** — the second column being the one that
 *   is never shipped and is reported so the argument for not shipping it is on
 *   the page.
 *
 * Nothing here decides anything. It is a report.
 */
import { z } from 'zod';
import { MAX_STATE_CHARS } from './types.js';

export const CalibrationBucket = z.strictObject({
  from: z.number().min(0).max(1),
  to: z.number().min(0).max(1),
  pairs: z.number().int().nonnegative(),
  /** Pairs in this bucket a human (or the fixture's truth) called one person. */
  same: z.number().int().nonnegative(),
  /** `same / pairs`, or null for an empty bucket. */
  sameRate: z.number().min(0).max(1).nullable(),
});
export type CalibrationBucket = z.infer<typeof CalibrationBucket>;

export const GateOutcome = z.strictObject({
  links: z.number().int().nonnegative(),
  truePositives: z.number().int().nonnegative(),
  falsePositives: z.number().int().nonnegative(),
  precision: z.number().min(0).max(1).nullable(),
  /**
   * `truePositives / positives`, over **every labelled pair in the report** and
   * not over the ones the provider happened to answer about.
   *
   * The two recalls on this page exist to be read against each other, and a
   * denominator that shrank with the provider's outages would flatter the
   * assist by exactly the pairs it could not help with: a run that judged half
   * its pairs would report the assist matching the gate's recall while linking
   * half as many people.
   */
  recall: z.number().min(0).max(1).nullable(),
  /** The denominator: labelled `same` pairs in the whole report. */
  positives: z.number().int().nonnegative(),
});
export type GateOutcome = z.infer<typeof GateOutcome>;

export const ThresholdRow = z.strictObject({
  threshold: z.number().min(0).max(1),
  /** The matcher's gate, with the provider's yes required beside it. */
  assist: GateOutcome,
  /** The provider deciding on its own. Never shipped; reported to be argued with. */
  alone: GateOutcome,
});
export type ThresholdRow = z.infer<typeof ThresholdRow>;

/**
 * What `MAX_STATE_CHARS` did to the states a run measured; the shape of
 * `StateTruncation` in `batch.ts`. A state over the limit is never
 * trimmed: it is the one subject left unjudged, so `rate` is the share of
 * subjects the limit cost an answer.
 */
export const StateTruncationReport = z.strictObject({
  limit: z.number().int().positive(),
  states: z.number().int().nonnegative(),
  overLimit: z.number().int().nonnegative(),
  rate: z.number().min(0).max(1).nullable(),
  overByMax: z.number().int().nonnegative(),
  overByTotal: z.number().int().nonnegative(),
  largest: z.number().int().nonnegative(),
  splitCalls: z.number().int().nonnegative(),
});
export type StateTruncationReport = z.infer<typeof StateTruncationReport>;

/** A run that measured nothing: nothing was cut. */
export function noTruncation(limit = MAX_STATE_CHARS): StateTruncationReport {
  return {
    limit,
    states: 0,
    overLimit: 0,
    rate: null,
    overByMax: 0,
    overByTotal: 0,
    largest: 0,
    splitCalls: 0,
  };
}

export const JudgmentEvalReport = z.strictObject({
  source: z.enum(['decisions', 'fixture']),
  provider: z.string(),
  /** One label for the run: the version the last call reported, or the one reused rows came from. */
  model: z.string(),
  /**
   * Every version behind a probability in this table, in the order first seen.
   * One entry is the ordinary case. More than one means an alias moved between
   * two calls of this run, so the table mixes versions and
   * `model` names only one of them; empty means nothing was judged.
   */
  models: z.array(z.string()),
  generatedAt: z.string(),
  /** Labelled pairs considered. */
  pairs: z.number().int().nonnegative(),
  /** Pairs the provider answered about. */
  judged: z.number().int().nonnegative(),
  /** Answers taken from stored shadow rows whose state hash still matched. */
  reused: z.number().int().nonnegative(),
  calls: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  breakerOpen: z.boolean(),
  /**
   * How many labelled pairs' states were over `MAX_STATE_CHARS`, and by how
   * much. Measured over every labelled pair the run could build a state for,
   * reused answers included, so the rate is about the data rather than about
   * which pairs this run happened to send.
   */
  truncation: StateTruncationReport,
  labels: z.strictObject({
    same: z.number().int().nonnegative(),
    different: z.number().int().nonnegative(),
  }),
  /** What the matcher's own gate did on these pairs, for comparison. */
  gate: GateOutcome,
  buckets: z.array(CalibrationBucket),
  auc: z.number().min(0).max(1).nullable(),
  brier: z.number().nullable(),
  thresholds: z.array(ThresholdRow),
  /** Why this report is not yet a decision. */
  note: z.string(),
});
export type JudgmentEvalReport = z.infer<typeof JudgmentEvalReport>;

export interface EvalRow {
  /** The provider's probability, or null when it was never asked or failed. */
  probability: number | null;
  /** The label: a human's decision, or the fixture's ground truth. */
  same: boolean;
  /** Whether the matcher's gate auto-linked (or would have) this pair. */
  autoLink: boolean;
}

/**
 * The report's sweep axis, not a gate default: every number here is a column
 * in the calibration table. These values do not configure the matcher
 * (ADR 0035).
 */
export const DEFAULT_THRESHOLDS = [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95] as const;

const ratio = (top: number, bottom: number): number | null => (bottom === 0 ? null : top / bottom);

/**
 * What a rule would have linked, and how much of the truth it would have found.
 *
 * `positives` is passed in rather than counted from `rows`, because the rules
 * on one page are applied to different sets: the matcher's gate is measured
 * over every labelled pair, the provider's rules only over the ones it
 * answered about. A recall each rule divided by its own denominator would not
 * be a comparison.
 */
function outcome(
  rows: readonly EvalRow[],
  positives: number,
  links: (row: EvalRow) => boolean,
): GateOutcome {
  let linked = 0;
  let tp = 0;
  for (const row of rows) {
    if (!links(row)) continue;
    linked += 1;
    if (row.same) tp += 1;
  }
  return {
    links: linked,
    truePositives: tp,
    falsePositives: linked - tp,
    precision: ratio(tp, linked),
    recall: ratio(tp, positives),
    positives,
  };
}

/**
 * AUC by the rank (Mann–Whitney) identity, with ties splitting the credit.
 *
 * Over judged rows only: a pair nobody asked about has no score to rank, and
 * scoring it 0 would read an outage as a confident "no".
 */
export function auc(rows: readonly { probability: number; same: boolean }[]): number | null {
  const positives = rows.filter((r) => r.same).length;
  const negatives = rows.length - positives;
  if (positives === 0 || negatives === 0) return null;
  const sorted = [...rows].sort((x, y) => x.probability - y.probability);
  const ranks = new Array<number>(sorted.length);
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1]?.probability === sorted[i]?.probability) j += 1;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[k] = rank;
    i = j + 1;
  }
  let sum = 0;
  for (let i = 0; i < sorted.length; i += 1) if (sorted[i]?.same) sum += ranks[i] ?? 0;
  return (sum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

export interface CalibrationInput {
  source: 'decisions' | 'fixture';
  provider: string;
  model: string;
  /** The distinct versions behind the judged rows; see `JudgmentEvalReport.models`. */
  models?: readonly string[];
  rows: readonly EvalRow[];
  reused?: number;
  calls?: number;
  failures?: number;
  breakerOpen?: boolean;
  truncation?: StateTruncationReport;
  buckets?: number;
  thresholds?: readonly number[];
  now?: Date;
}

export function calibrationReport(input: CalibrationInput): JudgmentEvalReport {
  const rows = input.rows;
  const judged = rows.filter((r): r is EvalRow & { probability: number } => r.probability !== null);
  const bucketCount = input.buckets ?? 10;
  const buckets: CalibrationBucket[] = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const from = i / bucketCount;
    const to = (i + 1) / bucketCount;
    // The last bucket is closed at 1 so a probability of exactly 1 has a home.
    const inside = judged.filter(
      (r) =>
        r.probability >= from && (i === bucketCount - 1 ? r.probability <= to : r.probability < to),
    );
    const same = inside.filter((r) => r.same).length;
    buckets.push({
      from,
      to,
      pairs: inside.length,
      same,
      sameRate: ratio(same, inside.length),
    });
  }
  // One denominator for every row on the page: see `outcome`.
  const positives = rows.filter((r) => r.same).length;
  const thresholds = (input.thresholds ?? DEFAULT_THRESHOLDS).map((threshold) => ({
    threshold,
    assist: outcome(judged, positives, (r) => r.autoLink && (r.probability ?? 0) >= threshold),
    alone: outcome(judged, positives, (r) => (r.probability ?? 0) >= threshold),
  }));
  const brier =
    judged.length === 0
      ? null
      : judged.reduce((sum, r) => sum + (r.probability - (r.same ? 1 : 0)) ** 2, 0) / judged.length;
  return JudgmentEvalReport.parse({
    source: input.source,
    provider: input.provider,
    model: input.model,
    models: [...(input.models ?? (judged.length === 0 ? [] : [input.model]))],
    generatedAt: (input.now ?? new Date()).toISOString(),
    pairs: rows.length,
    judged: judged.length,
    reused: input.reused ?? 0,
    calls: input.calls ?? 0,
    failures: input.failures ?? 0,
    breakerOpen: input.breakerOpen ?? false,
    truncation: input.truncation ?? noTruncation(),
    labels: {
      same: positives,
      different: rows.filter((r) => !r.same).length,
    },
    gate: outcome(rows, positives, (r) => r.autoLink),
    buckets,
    auc: auc(judged),
    brier,
    thresholds,
    note:
      'Measurement only: nothing in this release acts on a judgment. Read the calibration table ' +
      'before turning anything on, and remember that a bucket with few pairs in it says nothing.',
  });
}
