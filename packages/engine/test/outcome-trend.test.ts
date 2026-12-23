import { expect, it } from 'vitest';
import { buildTrend, prediction } from '../src/outcome-trend.js';

const data = [
  { offset: -3, current: false, met: 24, missed: 76, pending: 0 },
  { offset: -2, current: true, met: 8, missed: 22, pending: 0 },
  { offset: -1, current: true, met: 11, missed: 19, pending: 0 },
  { offset: 0, current: true, met: 17, missed: 43, pending: 0 },
  { offset: 1, current: false, met: 40, missed: 0, pending: 0 },
  { offset: 1, current: true, met: 0, missed: 0, pending: 60 },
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
    buildTrend([{ offset: 0, current: true, met: 0, missed: 1, pending: 1 }], 0, 1, true).forecast,
  ).toEqual([]);
  expect(prediction({ met: 0, measured: 40 }, 0)).toEqual({ lower: 0, upper: 0 });
  expect(prediction({ met: 40, measured: 40 }, 0)).toEqual({ lower: 1, upper: 1 });
  expect(prediction({ met: 0, measured: 40 }, 3000)).toBeNull();
  const large = prediction({ met: 50, measured: 100 }, 100000);
  expect(large?.lower).toBeCloseTo(0.403, 2);
  expect(large?.upper).toBeCloseTo(0.597, 2);
});
