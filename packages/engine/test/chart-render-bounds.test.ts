import { beforeAll, describe, expect, it } from 'vitest';
import { ChartRendererBusyError } from '../src/chart-worker.js';
import { renderChart } from '../src/charts.js';
import { DEFAULT_REPORTS } from '../src/default-reports.js';
import { classifyError } from '../src/errors.js';

/** Plausible rows for a default report's columns: dates, labels and counts. */
function rowsFor(columns: readonly string[]): Record<string, unknown>[] {
  return Array.from({ length: 6 }, (_, i) =>
    Object.fromEntries(
      columns.map((column) => {
        if (/week|month$|cohort$/.test(column))
          return [column, new Date(Date.UTC(2026, i, 1)).toISOString()];
        if (/source|kind|stage/.test(column)) return [column, ['github', 'slack', 'csv'][i % 3]];
        return [column, (i + 1) * 7];
      }),
    ),
  );
}

const base = {
  name: 'Report',
  description: null,
  id: '00000000-0000-4000-8000-000000000001',
  theme: 'light' as const,
  palette: 'categorical' as const,
};

describe('bounded chart rendering', () => {
  /*
   * The first render in a process pays the cold start: Vega's modules read and
   * compiled from disk for the worker, and the PNG rasteriser's native binding
   * loaded. Alone that is about two seconds on a laptop; under a full
   * `pnpm test`, sharing the machine with every other project, it can push
   * the first case past vitest's 5 s default. Pay the cold start once here
   * under its own timeout, so every case below times only its own render.
   */
  beforeAll(async () => {
    const report = DEFAULT_REPORTS[0];
    if (report === undefined) throw new Error('no default reports');
    const rows = rowsFor(report.columns);
    await renderChart({ ...base, chart: report.chart, rows, format: 'png' });
  }, 30_000);

  it.each(DEFAULT_REPORTS)('renders the $key default as SVG and PNG', async (report) => {
    const rows = rowsFor(report.columns);
    const svg = await renderChart({ ...base, chart: report.chart, rows, format: 'svg' });
    expect(svg.startsWith('<svg')).toBe(true);
    const png = await renderChart({ ...base, chart: report.chart, rows, format: 'png' });
    expect(Buffer.from(png, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('refuses a third concurrent render as retryable, then renders again', async () => {
    const report = DEFAULT_REPORTS[0];
    if (report === undefined) throw new Error('no default reports');
    const input = {
      ...base,
      chart: report.chart,
      rows: rowsFor(report.columns),
      format: 'svg' as const,
    };
    const first = renderChart(input);
    const second = renderChart(input);
    const third = renderChart(input).catch((error: unknown) => error);
    const refusal = await third;
    expect(refusal).toBeInstanceOf(ChartRendererBusyError);
    expect(classifyError(refusal)).toMatchObject({
      kind: 'chart_renderer_busy',
      code: 'CONFLICT',
      details: { retryAfterSeconds: 1 },
    });
    await Promise.all([first, second]);
    expect((await renderChart(input)).startsWith('<svg')).toBe(true);
  });
});
