import { outcomeChart } from '@ocmgr/chart-theme';
import { z } from 'zod';

// A fixed, parameterised report source. Never passed to an SQL executor.
// The plan and revision are reauthorised at run time, including parameter overrides.
export const outcomeSource = 'SELECT * FROM outcome_trend($1, $2, $3)';
export const outcomeParams = z.strictObject({
  1: z.uuid(),
  2: z.int().positive().max(2147483647),
  3: z.int().min(1).max(730),
});
export const interval = z.object({ lower: z.number(), upper: z.number() });
const sample = z.object({ met: z.number(), measured: z.number() });
const point = sample.extend({
  deadline: z.string(),
  series: z.enum(['Candidate', 'Baseline', 'Forecast']),
  rate: z.number(),
  lower: z.number().nullable(),
  upper: z.number().nullable(),
  current: z.boolean(),
});
export const outcomeTrend = z.object({
  source: z
    .string()
    .describe(
      'For create_report use this exact built-in source as sql, the supplied chart, and params 1 = plan UUID, 2 = revision, 3 = rolling days.',
    ),
  chart: z.record(z.string(), z.unknown()),
  rows: z.array(point),
  candidate: sample,
  baseline: sample,
  difference: interval.extend({ estimate: z.number() }).nullable(),
  forecast: z.array(interval.extend({ measured: z.number() })),
  end: z.string().nullable(),
  settling: z
    .number()
    .describe(
      'Current entries past their deadline but left out of both rates and the difference, because some results from the same time await a first source recheck.',
    ),
});
type Sample = z.infer<typeof sample>;
type Point = z.infer<typeof point>;
/** `awaiting`: incomplete before the first recheck. `overdue`: pending past the evaluation grace. */
type Bucket = {
  offset: number;
  current: boolean;
  met: number;
  missed: number;
  pending: number;
  lastPending?: string | null;
  awaiting: number;
  overdue: number;
};
const z95 = 1.95996398454;
export function wilson({ met, measured: n }: Sample, z = z95) {
  const p = met / n,
    k = z ** 2 / n;
  const radius = Math.sqrt(k * (p * (1 - p) + k / 4));
  return { lower: (p + k / 2 - radius) / (1 + k), upper: (p + k / 2 + radius) / (1 + k) };
}
// Newcombe's independent proportions interval uses the variance recovery
// from each Wilson bound. Keep full precision until presentation.
export function difference(a: Sample, b: Sample, z = z95) {
  if (!a.measured || !b.measured) return null;
  const p = a.met / a.measured,
    q = b.met / b.measured,
    x = wilson(a, z),
    y = wilson(b, z);
  return {
    estimate: p - q,
    lower: p - q - Math.hypot(p - x.lower, y.upper - q),
    upper: p - q + Math.hypot(x.upper - p, q - y.lower),
  };
}

// Predict the finite cohort's final fraction, conditioning on known results.
// Jeffreys prior. Log recurrence avoids underflow at large or extreme counts.
export function prediction({ met, measured: n }: Sample, remaining: number) {
  const a = met + 0.5,
    b = n - met + 0.5,
    total = n + remaining;
  const rate = (k: number) => (met + k) / total;
  if (remaining > 2000) {
    // Bound work per chart. Use a moment-matched approximation only when
    // neither tail is sparse; otherwise omit the band.
    if (Math.min(met, n - met) < 10) return null;
    const mean = (remaining * a) / (a + b);
    const radius = z95 * Math.sqrt((mean * (b / (a + b)) * (a + b + remaining)) / (a + b + 1));
    return {
      lower: rate(Math.max(0, Math.round(mean - radius))),
      upper: rate(Math.min(remaining, Math.round(mean + radius))),
    };
  }
  let log = 0,
    peak = 0;
  const weights = [0];
  for (let k = 0; k < remaining; k++) {
    log += Math.log(((remaining - k) * (a + k)) / ((k + 1) * (b + remaining - k - 1)));
    peak = Math.max(peak, log);
    weights.push(log);
  }
  const mass = weights.map((w) => Math.exp(w - peak));
  const sum = mass.reduce((v, w) => v + w, 0);
  function quantile(q: number) {
    let cumulative = 0;
    for (const [k, w] of mass.entries()) {
      cumulative += w;
      if (cumulative >= q * sum) return k;
    }
    return remaining;
  }
  return { lower: rate(quantile(0.025)), upper: rate(quantile(0.975)) };
}

export function buildTrend(
  buckets: Bucket[],
  asOf: number,
  step: number,
  independent: boolean,
): z.infer<typeof outcomeTrend> {
  const rows: Point[] = [];
  const candidate = { met: 0, measured: 0 },
    baseline = { met: 0, measured: 0 };
  const date = (offset: number) => new Date(asOf + offset * step).toISOString();
  const observed = (series: 'Candidate' | 'Baseline', value: Sample, offset: number) => {
    if (value.measured)
      rows.push({
        ...value,
        series,
        deadline: date(offset),
        rate: value.met / value.measured,
        current: offset === 0,
        lower: null,
        upper: null,
      });
  };
  const history: Sample[] = [];
  // A success counts at its deadline, but a miss waits up to a day for a source
  // run to confirm it. Counting that stretch would inflate the current rate
  // against a baseline that has settled, so hold it back from both cohorts.
  const held = Math.min(
    ...buckets.filter((b) => b.offset <= 0 && b.awaiting).map((b) => b.offset),
    1,
  );
  const heldBaseline = { met: 0, measured: 0 };
  let pending = 0,
    due = 0,
    settling = 0,
    overdue = false;
  for (const bucket of buckets) {
    if (bucket.current) {
      if (bucket.offset > 0) pending += bucket.pending;
      else due += bucket.pending;
      if (bucket.overdue) overdue = true;
    }
    if (bucket.offset > 0) continue;
    if (bucket.offset >= held) {
      if (bucket.current) settling += bucket.met + bucket.missed + bucket.awaiting;
      else {
        heldBaseline.met += bucket.met;
        heldBaseline.measured += bucket.met + bucket.missed;
      }
      continue;
    }
    if (!(bucket.met + bucket.missed)) continue;
    const target = bucket.current ? candidate : baseline;
    target.met += bucket.met;
    target.measured += bucket.met + bucket.missed;
    if (bucket.current) history.push({ ...target });
    if (bucket.offset < 0)
      observed(bucket.current ? 'Candidate' : 'Baseline', target, bucket.offset);
  }
  observed('Baseline', baseline, 0);
  observed('Candidate', candidate, 0);
  const futureBase = {
    met: baseline.met + heldBaseline.met,
    measured: baseline.measured + heldBaseline.measured,
  };
  const forecast: z.infer<typeof outcomeTrend>['forecast'] = [];
  const n = candidate.measured;
  // Known but held results stay unresolved here: conditioning on successes
  // alone would carry the same bias into the forecast.
  let projected = settling + due;
  const remaining = projected + pending;
  let end: string | null = null;
  if (n && independent && pending && !overdue && prediction(candidate, remaining)) {
    // Reconstruct earlier intervals for the same final cohort size, rather
    // than suggesting its unknown outcomes have already been measured.
    for (const threshold of [n / 4, n / 2, n]) {
      const sample = history.find((s) => s.measured >= threshold);
      if (!sample || sample.measured === forecast.at(-1)?.measured) continue;
      const bounds = prediction(sample, n + remaining - sample.measured);
      if (bounds) forecast.push({ measured: sample.measured, ...bounds });
    }
  }
  function project(deadline: string) {
    const bounds = prediction(candidate, projected);
    if (!bounds) return;
    end = deadline;
    rows.push({
      ...candidate,
      deadline: end,
      series: 'Forecast',
      current: false,
      ...bounds,
      rate: (candidate.met + (projected * (candidate.met + 0.5)) / (n + 1)) / (n + projected),
    });
  }
  if (forecast.length) project(date(0));
  // The baseline's own newest results can be settling too when its window is
  // longer than the period. Its line ends where they start.
  let settled = true;
  for (const b of buckets) {
    if (b.offset <= 0) continue;
    if (!b.current && b.awaiting) settled = false;
    if (!b.current && settled && b.met + b.missed) {
      futureBase.met += b.met;
      futureBase.measured += b.met + b.missed;
      observed('Baseline', futureBase, b.offset);
    } else if (b.current && b.pending && forecast.length) {
      projected += b.pending;
      project(b.lastPending ?? date(b.offset));
    }
  }
  return {
    source: outcomeSource,
    chart: outcomeChart,
    rows,
    candidate,
    baseline,
    difference: independent ? difference(candidate, baseline) : null,
    forecast,
    end,
    settling,
  };
}
