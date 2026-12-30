/**
 * The legend key has to be something a reader can see. The config keys a
 * series with a `stroke` symbol, which is right for a line and draws nothing
 * for a bar. Filled marks need a filled swatch beside each label.
 */
import { expect, it } from 'vitest';
import { chartConfig, themedSpec } from '../src/index.js';

const rows = [
  { month: '2026-08-01', kind: 'new', members: 3 },
  { month: '2026-08-01', kind: 'returning', members: 5 },
];
const encoding = () => ({
  x: { field: 'month', type: 'ordinal' },
  y: { field: 'members', type: 'quantitative' },
  color: { field: 'kind', type: 'nominal' },
});
const legendOf = (spec: Record<string, unknown>) =>
  (spec.encoding as { color: { legend?: unknown } }).color.legend;

it('keys a filled mark with a filled swatch', () => {
  for (const mark of ['bar', { type: 'bar', cornerRadiusEnd: 2 }, 'rect', 'area', 'arc'])
    expect(legendOf(themedSpec({ mark, encoding: encoding() }, rows))).toEqual({
      symbolType: 'square',
    });
});

it('keeps the stroke key for a line, and for a layer that draws one', () => {
  expect(chartConfig().legend.symbolType).toBe('stroke');
  expect(legendOf(themedSpec({ mark: 'line', encoding: encoding() }, rows))).toBeUndefined();
  const layered = themedSpec(
    { encoding: encoding(), layer: [{ mark: 'area' }, { mark: 'line' }] },
    rows,
  );
  expect(legendOf(layered)).toBeUndefined();
  const bars = themedSpec({ encoding: encoding(), layer: [{ mark: 'bar' }] }, rows);
  expect(legendOf(bars)).toEqual({ symbolType: 'square' });
});

it('leaves an author’s legend and a hidden legend alone', () => {
  const own = encoding();
  (own.color as Record<string, unknown>).legend = { symbolType: 'circle', orient: 'bottom' };
  expect(legendOf(themedSpec({ mark: 'bar', encoding: own }, rows))).toEqual({
    symbolType: 'circle',
    orient: 'bottom',
  });
  expect(legendOf(themedSpec({ mark: 'bar', encoding: encoding() }, rows.slice(0, 1)))).toBeNull();
});

it('keeps the legend of a series a transform makes', () => {
  // Wide rows folded into one line per column: `key` is in no row, and the
  // legend is the only thing that says which line is which.
  const wide = [
    { month: '2026-08-01', new: 3, returning: 5 },
    { month: '2026-09-01', new: 4, returning: 6 },
  ];
  const spec = themedSpec(
    {
      mark: 'line',
      transform: [{ fold: ['new', 'returning'] }],
      encoding: {
        x: { field: 'month', type: 'ordinal' },
        y: { field: 'value', type: 'quantitative' },
        color: { field: 'key', type: 'nominal' },
      },
    },
    wide,
  );
  expect(legendOf(spec)).toBeUndefined();
});

it('leaves the domain alone when encoding or transforms change zero values', () => {
  const zero = [{ members: 0 }, { members: 0 }, { members: 0 }];
  for (const change of [
    { aggregate: 'count' },
    { aggregate: 'valid' },
    { bin: true },
    { timeUnit: 'year' },
    { stack: 'normalize' },
  ]) {
    const y = { ...encoding().y, ...change };
    expect(themedSpec({ mark: 'bar', encoding: { y } }, zero).encoding).toEqual({ y });
  }
  const transform = [{ calculate: 'datum.members + 3', as: 'members' }];
  const bar = { mark: 'bar', encoding: { y: encoding().y } };
  const spec = { transform, layer: [bar] };
  expect(themedSpec(spec, zero).layer).toEqual([bar]);
  expect(themedSpec({ ...bar, transform }, zero).encoding).toEqual(bar.encoding);
});

it('gives a measure that is zero in every row an axis from 0 to 1', () => {
  const zero = rows.map((r) => ({ ...r, members: 0 }));
  const y = (data: Record<string, unknown>[], own: object = {}) => {
    const enc = encoding();
    Object.assign(enc.y, own);
    return (themedSpec({ mark: 'bar', encoding: enc }, data).encoding as { y: object }).y;
  };
  expect(y(zero, { axis: { format: '%' } })).toMatchObject({
    scale: { domainMax: 1 },
    axis: { format: '%', tickCount: 1 },
  });
  expect(y(rows)).toEqual({ field: 'members', type: 'quantitative' });
  expect(y([])).toEqual({ field: 'members', type: 'quantitative' });
  expect(y(zero, { scale: { domain: [0, 10] } })).toMatchObject({ scale: { domain: [0, 10] } });
});

it.each(['x', 'y'])('leaves the %s domain open for ranges with a zero baseline', (channel) => {
  const baseline = { field: 'low', type: 'quantitative' };
  const encoding = { [channel]: baseline, [`${channel}2`]: { field: 'high' } };
  const result = themedSpec({ mark: 'bar', encoding }, [
    { low: 0, high: 15 },
    { low: 0, high: 32 },
  ]);
  expect(result.encoding).toEqual(encoding);
  // Either end may come from the encoding that the layers share.
  const layered = { layer: [{ mark: 'bar', encoding: { [`${channel}2`]: { field: 'high' } } }] };
  const rows = [{ low: 0, high: 15 }];
  expect(themedSpec({ ...layered, encoding: { [channel]: baseline } }, rows).encoding).toEqual({
    [channel]: baseline,
  });
  // With both ends at zero there is still no range to read.
  expect(themedSpec({ mark: 'bar', encoding }, [{ low: 0, high: 0 }]).encoding).toMatchObject({
    [channel]: { scale: { domainMax: 1 } },
  });
});
it.each([7, 28])('preserves a hidden axis for dates %i days apart', (gap) => {
  const rows = [0, 1, 2].map((i) => ({
    date: new Date(Date.UTC(2026, 0, 1 + i * gap)).toISOString(),
  }));
  const x = { field: 'date', type: 'temporal', axis: null };
  expect(themedSpec({ mark: 'line', encoding: { x } }, rows)).toMatchObject({
    encoding: { x: { axis: null, scale: { type: 'utc' } } },
  });
});
