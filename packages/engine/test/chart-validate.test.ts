/**
 * Saving and rendering a chart spec, with no database: the validator and the
 * renderer are pure, so none of this needs Docker. The saved
 * report lifecycle is in `reports.test.ts`.
 */
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { renderChartSvg } from '../src/chart-worker.js';
import { renderChart, validateChart } from '../src/charts.js';

const chart = {
  data: { name: 'rows' },
  mark: 'bar',
  encoding: { x: { field: 'source', type: 'nominal' }, y: { field: 'n', type: 'quantitative' } },
};
it('validates actual Vega-Lite schema, source restrictions, expressions and byte cap', () => {
  expect(() => validateChart(chart)).not.toThrow();
  for (const spec of [
    { ...chart, mark: 'nonsense' },
    { ...chart, data: { url: 'https://example.com/data' } },
    { ...chart, datasets: { rows: [] } },
    { ...chart, transform: [{ calculate: '1+1', as: 'x' }] },
    { ...chart, description: 'x'.repeat(64001) },
    { ...chart, mark: { type: 'bar', color: 'red' } },
    { ...chart, mark: 'image' },
    {
      ...chart,
      encoding: { x: { field: 'source', type: 'nominal', axis: { labelExpr: 'datum.label' } } },
    },
    {
      ...chart,
      encoding: {
        color: {
          condition: { test: { field: 'n', equal: 3 }, value: 'red' },
          field: 'n',
          type: 'quantitative',
        },
      },
    },
    { ...chart, data: { values: [] } },
  ])
    expect(() => validateChart(spec)).toThrow();
});
/*
 * Without the ceilings these specs can exhaust memory or draw tens of
 * megabytes of SVG, and `run_report` is a `read` any caller can repeat.
 * Refuse them at save so no stored spec can cause that workload.
 */
it('refuses the spec numbers that size Vega’s dataflow rather than the rows', () => {
  const quantitative = { field: 'n', type: 'quantitative' };
  for (const spec of [
    { ...chart, encoding: { x: { ...quantitative, bin: { maxbins: 2000000 } } } },
    { ...chart, encoding: { x: { ...quantitative, bin: { step: 0.00001 } } } },
    { ...chart, encoding: { x: { ...quantitative, axis: { tickCount: 10000000 } } } },
    { ...chart, encoding: { y: { ...quantitative, axis: { tickCount: 100000 } } } },
    { ...chart, width: 200000, height: 200000 },
    { ...chart, columns: 5000 },
    { ...chart, transform: [{ density: 'n', steps: 1000000000 }] },
    { ...chart, transform: [{ density: 'n', minsteps: 1000000000 }] },
    { ...chart, transform: [{ density: 'n', maxsteps: 1000000000 }] },
    { ...chart, transform: [{ quantile: 'n', step: 0.000000001 }] },
    {
      ...chart,
      transform: [{ impute: 'n', key: 'source', keyvals: { start: 0, stop: 1000000000 } }],
    },
    { ...chart, encoding: { x: { ...quantitative, scale: { bins: { step: 0.000000001 } } } } },
    {
      ...chart,
      encoding: { x: { field: 'day', type: 'temporal', axis: { tickCount: 'millisecond' } } },
    },
    {
      ...chart,
      encoding: {
        x: {
          field: 'day',
          type: 'temporal',
          axis: { tickCount: { interval: 'millisecond', step: 1 } },
        },
      },
    },
  ])
    expect(() => validateChart(spec)).toThrow();
  // The shapes the ceilings are sized to leave alone.
  for (const spec of [
    { ...chart, encoding: { x: { ...quantitative, bin: true } } },
    { ...chart, encoding: { x: { ...quantitative, bin: { maxbins: 30, nice: true } } } },
    { ...chart, encoding: { x: { ...quantitative, axis: { tickCount: 6 } } } },
    { ...chart, width: 600, height: 240 },
    { ...chart, transform: [{ density: 'n', steps: 100 }] },
    { ...chart, transform: [{ quantile: 'n', step: 0.05 }] },
    { ...chart, transform: [{ impute: 'n', key: 'source', keyvals: [0, 1, 2] }] },
  ])
    expect(() => validateChart(spec)).not.toThrow();
});
it('renders theme expressions without runtime code generation', async () => {
  // Ajv compiles the fixed schema once; this test targets Vega expression execution.
  validateChart(chart);
  await Promise.all([import('vega'), import('vega-lite'), import('vega-interpreter')]);
  const original = globalThis.Function;
  vi.stubGlobal('Function', () => {
    throw new Error('Runtime code generation is disabled');
  });
  try {
    const svg = await renderChart({
      chart,
      rows: [{ source: 'github', n: 3 }],
      name: 'Contributors',
      description: 'Not team · all history',
      id: 'contributors',
      theme: 'light',
      palette: 'categorical',
      format: 'svg',
    });
    expect(svg).toContain('github');
    expect(svg).toContain('Contributors');
  } finally {
    vi.stubGlobal('Function', original);
  }
});
it('renders matching 800×450 PNGs in both themes without fetching data', async () => {
  for (const theme of ['light', 'dark'] as const) {
    const data = await renderChart({
      chart,
      rows: [{ source: 'github', n: 3 }],
      name: 'Contributors',
      description: 'Not team · last 12 weeks',
      id: 'contributors',
      theme,
      palette: 'categorical',
      format: 'png',
    });
    const metadata = await sharp(Buffer.from(data, 'base64')).metadata();
    expect(metadata.width).toBe(800);
    expect(metadata.height).toBe(450);
    expect(metadata.format).toBe('png');
  }
});
it('contains compound dataflow expansion and can render again after terminating it', async () => {
  const input = {
    rows: [{ source: 'github', n: 3 }],
    name: 'Bounded render',
    description: null,
    id: 'bounded',
    theme: 'light' as const,
    palette: 'categorical' as const,
    format: 'svg' as const,
  };
  // Every knob individually meets the validator's ceiling. Each fold multiplies
  // its predecessor's rows, so this cannot safely run on the API event loop.
  const expanding = {
    ...chart,
    transform: Array.from({ length: 5 }, () => ({
      fold: Array.from({ length: 50 }, (_, i) => `field${i}`),
    })),
  };
  expect(() => validateChart(expanding)).not.toThrow();
  const refused = expect(renderChart({ ...input, chart: expanding })).rejects.toThrow(
    /rendering budget/,
  );
  // This timer executes while the worker is expanding its dataflow.
  const start = performance.now();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(performance.now() - start).toBeLessThan(2000);
  await refused;
  expect(await renderChart({ ...input, chart })).toContain('github');
});
it('terminates a worker at its deadline and releases its rendering slot', async () => {
  // A deadline shorter than worker startup exercises termination itself,
  // independently of which memory/CPU budget the expansion test exhausts.
  for (let attempt = 0; attempt < 3; attempt++)
    await expect(renderChartSvg(chart, 1)).rejects.toThrow(/rendering budget/);
});
