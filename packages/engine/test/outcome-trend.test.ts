import { expect, it } from 'vitest';
import { buildTrend, prediction } from '../src/outcome-trend.js';

const ok = { awaiting: 0, overdue: 0 };
const data = [
  { offset: -3, current: false, met: 24, missed: 76, pending: 0, ...ok },
  { offset: -2, current: true, met: 8, missed: 22, pending: 0, ...ok },
  { offset: -1, current: true, met: 11, missed: 19, pending: 0, ...ok },
  { offset: 0, current: true, met: 17, missed: 43, pending: 0, ...ok },
  { offset: 1, current: false, met: 40, missed: 0, pending: 0, ...ok },
  { offset: 1, current: true, met: 0, missed: 0, pending: 60, ...ok },
];
it('compares like deadlines without using later baseline observations', () => {
  const trend = buildTrend(data, 0, 86400000, true);
  expect(trend.baseline).toEqual({ met: 24, measured: 100 });
  expect(trend.difference?.estimate).toBeCloseTo(0.06);
  expect(trend.difference?.lower).toBeCloseTo(-0.05879, 4);
  expect(trend.difference?.upper).toBeCloseTo(0.17374, 4);
  expect(trend.forecast).toEqual([
    { measured: 30, lower: 26 / 180, upper: 77 / 180 },
    { measured: 60, lower: 41 / 180, upper: 75 / 180 },
    { measured: 120, lower: 46 / 180, upper: 63 / 180 },
  ]);
  expect(trend.rows.at(-1)).toMatchObject({ series: 'Forecast', lower: 46 / 180, upper: 63 / 180 });
  expect(trend.rows.filter((r) => r.current).map((r) => r.rate)).toEqual([0.24, 0.3]);
});
it('withholds inferences on repeated members and does not project unresolved overdue cases', () => {
  expect(buildTrend(data, 0, 1, false)).toMatchObject({
    difference: null,
    forecast: [],
    end: null,
  });
  expect(buildTrend([], 0, 1, true)).toMatchObject({ rows: [], difference: null, forecast: [] });
  expect(
    buildTrend(
      [{ offset: 0, current: true, met: 0, missed: 1, pending: 1, awaiting: 0, overdue: 1 }],
      0,
      1,
      true,
    ).forecast,
  ).toEqual([]);
  expect(prediction({ met: 0, measured: 40 }, 0)).toEqual({ lower: 0, upper: 0 });
  expect(prediction({ met: 40, measured: 40 }, 0)).toEqual({ lower: 1, upper: 1 });
  expect(prediction({ met: 0, measured: 40 }, 3000)).toBeNull();
  const large = prediction({ met: 50, measured: 100 }, 100000);
  expect(large?.lower).toBeCloseTo(0.403, 2);
  expect(large?.upper).toBeCloseTo(0.597, 2);
});
it('holds back a stretch whose misses still await a recheck, in both cohorts', () => {
  // Everyone succeeds 25% of the time. Successes in the last bucket are in, misses are not.
  const at = (offset: number, current: boolean) => ({
    offset,
    current,
    met: 25,
    missed: 75,
    pending: 0,
    ...ok,
  });
  const future = { offset: 1, current: true, met: 0, missed: 0, pending: 100, ...ok };
  const trend = buildTrend(
    [
      at(-1, false),
      at(-1, true),
      at(0, false),
      { ...at(0, true), missed: 0, awaiting: 75 },
      at(1, false),
      future,
    ],
    0,
    1,
    true,
  );
  expect(trend).toMatchObject({
    candidate: { met: 25, measured: 100 },
    baseline: { met: 25, measured: 100 },
    difference: { estimate: 0 },
    settling: 100,
  });
  // The held 100 and the pending 100 are both still to come.
  expect(trend.forecast.at(-1)).toEqual({
    measured: 100,
    ...prediction({ met: 25, measured: 100 }, 200),
  });
  // Baseline results that are already known rejoin its line after today.
  expect(trend.rows.filter((r) => r.series === 'Baseline').at(-1)).toMatchObject({
    met: 75,
    measured: 300,
  });
  // Waiting for the next evaluation is not overdue.
  const due = buildTrend(
    [at(0, true), { ...at(0, true), met: 0, missed: 0, pending: 1 }, future],
    0,
    1,
    true,
  );
  expect(due.forecast).toHaveLength(1);
});
it('ends the baseline line where its own results are still settling', () => {
  const b = { current: false, met: 5, missed: 5, pending: 0, ...ok };
  const { rows } = buildTrend(
    [
      { ...b, offset: 0 },
      { ...b, offset: 1 },
      { ...b, offset: 2, missed: 0, awaiting: 5 },
    ],
    0,
    1,
    true,
  );
  expect(rows.at(-1)).toMatchObject({ series: 'Baseline', met: 10, measured: 20 });
});
