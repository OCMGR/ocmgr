import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import type { Report } from '../src/api/reports.js';
import { mountAt } from './render.js';
import { server } from './server.js';

const embed = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('Untrusted chart reached browser Vega');
  }),
);
vi.mock('vega-embed', () => ({ default: embed }));
afterEach(() => vi.unstubAllGlobals());

const report: Report = {
  id: 'a1000000-0000-4000-8000-000000000001',
  name: 'Saved expansion',
  description: 'A saved community report',
  sql: 'select 1 as n',
  params: {},
  // This passes the chart schema but expands one row 50^5 times. Never execute
  // it in the test browser: the server's worker budget owns this refusal.
  chart: {
    data: { name: 'rows' },
    mark: 'bar',
    encoding: { color: { field: 'kind', type: 'nominal' } },
    transform: Array.from({ length: 5 }, () => ({
      fold: Array.from({ length: 50 }, (_, i) => `field${i}`),
    })),
  },
  pinned: true,
  default_key: null,
  created_by: 'user:ada',
  starred: false,
  tags: [],
  via_agent: false,
  created_by_label: 'Ada',
  chart_type: 'Bar chart',
  updated_at: '2026-09-26T00:00:00Z',
};

it.each(['/reports?open=a1000000-0000-4000-8000-000000000001', '/'])(
  'shows bounded render failures without executing saved specs at %s',
  async (path) => {
    const requests: Record<string, unknown>[] = [];
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
      http.post('/v1/reports/:id/run', async ({ request }) => {
        requests.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(
          { error: { code: 'USAGE', message: 'Chart exceeded its rendering budget' } },
          { status: 400 },
        );
      }),
    );
    mountAt(path);
    expect(await screen.findByText('Chart exceeded its rendering budget')).toBeVisible();
    expect(requests).toEqual([
      {
        params: {},
        format: 'svg',
        theme: 'light',
        palette: 'categorical',
        ...(path === '/' ? { compact: true } : {}),
      },
    ]);
    expect(embed).not.toHaveBeenCalled();
  },
);

it('displays an inert image, retains table rows, and rerenders palettes with URL cleanup', async () => {
  const createObjectURL = vi.fn(() => `blob:chart-${Math.random()}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const requests: Record<string, unknown>[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', async ({ request }) => {
      const input = (await request.json()) as Record<string, unknown>;
      requests.push(input);
      return HttpResponse.json({
        report,
        format: 'svg',
        data: `<svg xmlns="http://www.w3.org/2000/svg"><text>${String(input.palette)}</text></svg>`,
        rows: [{ n: 42 }],
        columns: [{ name: 'n', type: 'integer' }],
        duration_ms: 1,
        truncated: false,
      });
    }),
  );
  const { user, unmount } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  const image = await screen.findByRole('img', { name: report.name });
  expect(image.getAttribute('src')).toMatch(/^blob:chart-/);
  // The chart is an image, never SVG in our own page.
  const chart = screen.getByRole('region', { name: report.name });
  expect(chart).toContainElement(image);
  expect(chart.querySelector('svg')).toBeNull();
  expect(await screen.findByRole('cell', { name: '42' })).toBeVisible();
  expect(screen.getByLabelText('Chart colors')).toHaveAccessibleDescription(
    'Chart colors apply to the series or to a numeric color scale.',
  );
  await user.selectOptions(screen.getByLabelText('Chart colors'), 'diverging');
  await waitFor(() =>
    expect(requests.at(-1)).toMatchObject({ format: 'svg', palette: 'diverging' }),
  );
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
  expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  expect(embed).not.toHaveBeenCalled();
});

/*
 * The server's image draws its own title, definition and stamp, so another
 * heading would repeat them. A Home pin has no result table; it needs a
 * way to reach exact values without hover labels.
 */
it.each(['/reports?open=a1000000-0000-4000-8000-000000000001', '/'])(
  'keeps report values reachable from the compact Home image at %s',
  async (path) => {
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:chart',
        revokeObjectURL: () => {},
      }),
    );
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
      http.post('/v1/reports/:id/run', () =>
        HttpResponse.json({
          report,
          format: 'svg',
          data: '<svg xmlns="http://www.w3.org/2000/svg"><text>chart</text></svg>',
          rows: [{ n: 1234 }],
          columns: [{ name: 'n', type: 'integer' }],
          duration_ms: 1,
          truncated: false,
        }),
      ),
    );
    const { user } = mountAt(path);
    await screen.findByRole('img', { name: report.name });
    if (path === '/') {
      await user.click(screen.getByRole('link', { name: report.name }));
      await screen.findByRole('cell', { name: '1234' });
    }
    const chart = screen.getByRole('img', { name: report.name }).closest('section') as HTMLElement;
    expect(within(chart).queryByRole('heading')).toBeNull();
    expect(within(chart).queryByText('A saved community report')).toBeNull();
    expect(await screen.findByRole('cell', { name: '1234' })).toBeVisible();
  },
);

it('runs only the two visible Home pins through two rendering slots', async () => {
  let active = 0;
  let maximum = 0;
  let completed = 0;
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: Array.from({ length: 6 }, (_, i) => ({
          ...report,
          id: `report-${i}`,
          name: `Pinned ${i}`,
        })),
      }),
    ),
    http.post('/v1/reports/:id/run', async () => {
      maximum = Math.max(maximum, ++active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      completed++;
      return HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false });
    }),
  );
  mountAt('/');
  await waitFor(() => expect(completed).toBe(2));
  expect(maximum).toBe(2);
  expect(embed).not.toHaveBeenCalled();
});

it.each([
  {
    key: 'active-weekly',
    name: 'Active members, weekly',
    rows: [{ week: '2026-08-03', members: 42 }],
    value: '42',
  },
  {
    key: 'responsiveness',
    name: 'Time to first team reply',
    rows: [{ week: '2026-08-03', known_threads: 5, answered_threads: 2, median_hours: 0.5 }],
    value: '0.5',
  },
  {
    key: 'retention-cohorts',
    name: 'Retention by first-seen month',
    rows: [
      {
        cohort: '2026-01-01',
        month_number: 7,
        cohort_members: 3,
        active_members: 1,
        retained_percent: 33.3,
      },
    ],
    value: '33.3',
  },
])(
  'keeps shared $key values reachable from Home with the existing chart fields',
  async ({ key, name, rows, value }) => {
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:shared-metric',
        revokeObjectURL: () => {},
      }),
    );
    const saved = { ...report, name, default_key: key };
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports: [saved] })),
      http.post('/v1/reports/:id/run', () =>
        HttpResponse.json({
          report: saved,
          format: 'svg',
          data: '<svg xmlns="http://www.w3.org/2000/svg"/>',
          rows,
          columns: Object.entries(rows[0] ?? {}).map(([name, value]) => ({
            name,
            type: typeof value === 'number' ? 'numeric' : 'date',
          })),
          duration_ms: 1,
          truncated: false,
        }),
      ),
    );
    const { user } = mountAt('/');
    expect(await screen.findByRole('img', { name })).toHaveAttribute('src', 'blob:shared-metric');
    await user.click(screen.getByRole('link', { name }));
    expect(await screen.findByRole('cell', { name: value })).toBeVisible();
    for (const column of Object.keys(rows[0] ?? {}))
      expect(screen.getByRole('columnheader', { name: column })).toBeVisible();
    expect(embed).not.toHaveBeenCalled();
  },
);

const run = (rows: Record<string, unknown>[]) =>
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({ reports: [{ ...report, chart: null, chart_type: 'Table' }] }),
    ),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        report: { ...report, chart: null },
        format: 'json',
        rows,
        columns: [
          { name: 'channel', type: '25' },
          { name: 'members', type: '23' },
        ],
        duration_ms: 1,
        truncated: false,
      }),
    ),
  );

it('shows the whole of a long text value, and keeps a number on one line', async () => {
  const channel = 'Questions about self-hosting, upgrades and moving from another community tool';
  run([{ channel, members: 1284302 }]);
  mountAt(`/reports?open=${report.id}`);
  const cell = await screen.findByRole('cell', { name: channel });
  expect(cell).toHaveClass('whitespace-normal');
  expect(cell).not.toHaveClass('truncate');
  expect(screen.getByRole('cell', { name: '1284302' })).toHaveClass('whitespace-nowrap');
});

it('names the columns of a result with no rows', async () => {
  run([]);
  mountAt(`/reports?open=${report.id}`);
  expect(await screen.findByText('No rows for this range')).toBeVisible();
  expect(screen.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
    'channel',
    'members',
  ]);
});

it('pages through repeated report rows and shows the final partial page', async () => {
  run([...Array(100).fill({ channel: 'Same', members: 1 }), { channel: 'Last', members: 2 }]);
  const { user } = mountAt(`/reports?open=${report.id}`);
  expect(await screen.findAllByText('Same')).toHaveLength(100);
  expect(screen.queryByText('Last')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Next' }));
  expect(await screen.findByText('Last')).toBeVisible();
  expect(screen.queryByText('Same')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Previous' }));
  expect(await screen.findAllByText('Same')).toHaveLength(100);
});
