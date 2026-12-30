import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import type { Report } from '../src/api/reports.js';
import { mountAt } from './render.js';
import { server } from './server.js';

it('runs bound parameters, pins, edits metadata and confirms deletion', async () => {
  let report: Report = {
    id: 'a1000000-0000-4000-8000-000000000001',
    name: 'Active members',
    description: 'Not team · selected period',
    sql: 'select $1 as n',
    params: { 1: 12 },
    chart: null,
    pinned: false,
    default_key: null,
    created_by: 'user:ada',
    starred: false,
    tags: [],
    via_agent: false,
    created_by_label: 'Ada',
    chart_type: 'Table',
    updated_at: '2026-09-15T00:00:00Z',
  };
  let deleted = false;
  const calls: Record<string, unknown>[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: deleted ? [] : [report] })),
    http.post('/v1/reports/:id/run', async ({ request }) => {
      const input = (await request.json()) as { params: { 1: number } };
      calls.push(input);
      return HttpResponse.json({
        report,
        format: 'json',
        rows: [{ n: input.params[1] }],
        columns: [{ name: 'n', type: 'integer' }],
        truncated: input.params[1] === 12,
        duration_ms: 42,
        sql: report.sql,
      });
    }),
    http.patch('/v1/reports/:id', async ({ request }) => {
      report = {
        ...report,
        ...((await request.json()) as Partial<Report>),
        updated_at: new Date().toISOString(),
      };
      return HttpResponse.json(report);
    }),
    http.post('/v1/reports/:id/delete', () => {
      deleted = true;
      return HttpResponse.json({ id: report.id, deleted: true });
    }),
  );
  const { user } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  await screen.findByText('ran in 42 ms · 1 row');
  expect(screen.getByText(/Result truncated/)).toHaveTextContent(
    'The CSV contains only the rows in this result.',
  );
  const input = screen.getByRole('spinbutton', { name: 'Parameter 1' });
  // An empty number box is unfinished input, not zero, and cannot be run.
  await user.clear(input);
  expect(input).toHaveValue(null);
  expect(screen.getByRole('button', { name: 'Run report' })).toBeDisabled();
  await user.type(input, '2.5');
  expect(input).toHaveValue(2.5);
  expect(input).toBeValid();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ params: { 1: 2.5 } }));
  await waitFor(() => expect(screen.queryByText(/Result truncated/)).not.toBeInTheDocument());
  await user.clear(input);
  await user.type(input, '-3');
  expect(input).toHaveValue(-3);
  await user.click(screen.getByRole('button', { name: 'Run report' }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ params: { 1: -3 } }));
  await user.clear(input);
  await user.type(input, '8');
  await user.click(screen.getByRole('button', { name: 'Run report' }));
  await waitFor(() => expect(calls.at(-1)).toMatchObject({ params: { 1: 8 } }));
  await user.click(screen.getByRole('button', { name: 'Pin to Home' }));
  await screen.findByRole('button', { name: 'Unpin from Home' });
  expect(report.pinned).toBe(true);
  // Pinning is not an edit: the parameter just run, and its answer, stay.
  expect(screen.getByRole('spinbutton', { name: 'Parameter 1' })).toHaveValue(8);
  expect(calls.at(-1)).toMatchObject({ params: { 1: 8 } });
  await user.click(screen.getByRole('button', { name: 'Report actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit report' }));
  await user.type(screen.getByLabelText('Name'), ' discarded');
  await user.type(screen.getByLabelText('Definition'), ' discarded');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Report actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit report' }));
  const name = screen.getByRole('textbox', { name: 'Name' });
  expect(name).toHaveValue('Active members');
  expect(screen.getByLabelText('Definition')).toHaveValue('Not team · selected period');
  expect(input).toHaveValue(8);
  await user.clear(name);
  await user.type(name, 'Returning members');
  await user.clear(screen.getByRole('textbox', { name: 'Definition' }));
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByRole('heading', { name: 'Returning members', level: 2 });
  expect(report.sql).toBe('select $1 as n');
  expect(report.params).toEqual({ 1: 8 });
  // An emptied definition is no definition, not an empty string.
  expect(report.description).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Report actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Delete report' }));
  const dialog = await screen.findByRole('dialog');
  expect(deleted).toBe(false);
  await user.click(within(dialog).getByRole('button', { name: 'Delete report' }));
  await screen.findByText('Your community, right now');
  expect(deleted).toBe(true);
});
it('keeps the report title and definition on query failure, with Show SQL', async () => {
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: [
          {
            id: 'a1000000-0000-4000-8000-000000000001',
            name: 'Retention',
            description: 'Not team · monthly cohorts',
            sql: 'select 1',
            params: {},
            chart: null,
            pinned: false,
            default_key: null,
            created_by: 'user:ada',
            updated_at: '2026-09-15T00:00:00Z',
          },
        ],
      }),
    ),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json(
        { error: { code: 'USAGE', message: 'Query stopped after 5 seconds' } },
        { status: 400 },
      ),
    ),
  );
  const { user } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  await screen.findByText('Query stopped after 5 seconds');
  expect(screen.getByRole('heading', { name: 'Retention', level: 2 })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Show SQL' }));
  expect(screen.getByText('select 1')).toBeVisible();
});

it('restores from the empty state and reloads the saved reports', async () => {
  let restored = false;
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: restored
          ? [
              {
                id: 'a1000000-0000-4000-8000-000000000001',
                name: 'Active members, weekly',
                description: 'Distinct contributors',
                sql: 'select 1',
                params: {},
                chart: null,
                pinned: true,
                default_key: 'active-weekly',
                created_by: 'system:',
                updated_at: '2026-09-26T00:00:00Z',
              },
            ]
          : [],
      }),
    ),
    http.post('/v1/reports/restore-defaults', () => {
      restored = true;
      return HttpResponse.json({ added: ['active-weekly'], unpinned: [], kept: [], removed: [] });
    }),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], truncated: false, duration_ms: 1 }),
    ),
  );
  const { user } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  await screen.findByText(
    'No reports yet. Restore the default set, or ask your agent to save one.',
  );
  // One control, in the empty state: the header's copy only appears once there
  // is a list for it to top up.
  const controls = screen.getAllByRole('button', { name: 'Restore defaults' });
  expect(controls).toHaveLength(1);
  const restore = controls[0];
  if (!restore) throw new Error('No empty-state restore');
  await user.click(restore);
  await screen.findByRole('heading', { name: 'Active members, weekly', level: 2 });
  expect(restored).toBe(true);
});
it('says so when a restore finds nothing missing, and when defaults arrive unpinned', async () => {
  let answer: Record<string, string[]> = { added: [], unpinned: [], kept: ['a'], removed: [] };
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: [
          {
            id: 'a1000000-0000-4000-8000-000000000001',
            name: 'Active members, weekly',
            description: 'Distinct contributors',
            sql: 'select 1',
            params: {},
            chart: null,
            pinned: true,
            default_key: 'active-weekly',
            created_by: 'system:',
            updated_at: '2026-09-26T00:00:00Z',
          },
        ],
      }),
    ),
    http.post('/v1/reports/restore-defaults', () => HttpResponse.json(answer)),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], truncated: false, duration_ms: 1 }),
    ),
  );
  const { user } = mountAt('/reports?open=a1000000-0000-4000-8000-000000000001');
  await screen.findByRole('heading', { name: 'Active members, weekly', level: 2 });
  await user.click(screen.getByRole('button', { name: 'Restore defaults' }));
  expect(await screen.findByText('Nothing was missing.')).toBeVisible();

  answer = {
    added: ['new-vs-returning', 'source-mix'],
    unpinned: ['source-mix'],
    kept: [],
    removed: [],
  };
  await user.click(screen.getByRole('button', { name: 'Restore defaults' }));
  expect(await screen.findByText('Added 2 default reports.')).toBeVisible();
  expect(
    screen.getByText('1 added unpinned: Home already shows six pinned reports.'),
  ).toBeVisible();

  answer = {
    added: [],
    unpinned: [],
    kept: ['active-weekly'],
    updated: ['active-weekly'],
    removed: [],
  };
  await user.click(screen.getByRole('button', { name: 'Restore defaults' }));
  expect(await screen.findByText('Updated 1 default report.')).toBeVisible();
});
it('shows all Home pins and links to all reports', async () => {
  const names = [
    'Active members, weekly',
    'New vs returning, monthly',
    'Where the community is active',
  ] as const;
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: names.map((name, i) => ({
          id: `report-${i}`,
          name,
          description: 'Community metric',
          sql: 'select 1',
          params: {},
          chart: null,
          pinned: true,
          created_by: 'system:',
          updated_at: '2026-09-26T00:00:00Z',
          default_key: null,
        })),
      }),
    ),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], truncated: false, duration_ms: 1 }),
    ),
  );
  mountAt('/');
  for (const name of names) expect(await screen.findByRole('link', { name })).toBeVisible();
  expect(screen.getByRole('link', { name: 'All reports →' })).toHaveAttribute('href', '/reports');
  expect(screen.getByRole('link', { name: names[0] })).toHaveAttribute(
    'href',
    '/reports?open=report-0',
  );
});

const pinnedReport = (over: Partial<Report>): Report => ({
  id: 'r1',
  name: 'Active members, weekly',
  description: 'Community metric',
  sql: 'select 1',
  params: {},
  chart: { mark: 'line' } as Report['chart'],
  pinned: true,
  created_by: 'system:',
  starred: false,
  tags: [],
  via_agent: false,
  created_by_label: 'Datum default',
  chart_type: 'Line chart',
  updated_at: '2026-09-26T00:00:00Z',
  default_key: null,
  ...over,
});

it('opens a Home chart tile’s values, and counts one row in the singular (F-reports-2, F-reports-8)', async () => {
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: [
          pinnedReport({}),
          pinnedReport({ id: 'r2', name: 'Contributor funnel', chart: null }),
        ],
      }),
    ),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        format: 'svg',
        data: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        rows: [{ week: '2026-09-07', members: 4 }],
        columns: [
          { name: 'week', type: 'date' },
          { name: 'members', type: 'integer' },
        ],
        truncated: false,
        duration_ms: 1,
      }),
    ),
  );
  const { user } = mountAt('/');
  const values = await screen.findByText('Values');
  expect(screen.queryByRole('table', { name: 'Report rows', hidden: true })).toBeNull();
  await user.click(values);
  expect(await screen.findByRole('cell', { name: '4' })).toBeVisible();
  // The table tile has no Values; it says how many rows to open.
  expect(screen.getAllByText('Values')).toHaveLength(1);
  expect(await screen.findByText('1 row · Open report →')).toBeVisible();
});

it('names chart kinds and creators in words in the report list (F-reports-6)', async () => {
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({
        reports: [
          pinnedReport({}),
          pinnedReport({
            id: 'r2',
            name: 'Retention',
            chart: { mark: 'rect' } as Report['chart'],
            created_by: 'api:6f1c2a9e-0000-4000-8000-000000000000',
          }),
          pinnedReport({ id: 'r3', name: 'Funnel', chart: null, created_by: 'user:gone' }),
          pinnedReport({
            id: 'r4',
            name: 'Terminal report',
            chart: null,
            created_by: 'operator:Sam',
          }),
        ],
      }),
    ),
  );
  mountAt('/reports');
  expect(await screen.findByText('Line chart')).toBeVisible();
  expect(screen.getByText('Heatmap')).toBeVisible();
  expect(screen.getAllByText('Table')).toHaveLength(2);
  expect(screen.getByText(/^Datum default · /)).toBeVisible();
  expect(screen.getByText(/^API key · /)).toBeVisible();
  expect(screen.getByText(/^Team member · /)).toBeVisible();
  expect(screen.getByText(/^Sam \(terminal\) · /)).toBeVisible();
  expect(screen.queryByText(/system:/)).toBeNull();
});

it('shows the run caption but edits the saved definition', async () => {
  const report = pinnedReport({
    id: 'a1000000-0000-4000-8000-000000000001',
    description: 'Last 12 weeks',
    default_key: 'active-weekly',
    params: { 1: '2026-11-15', 2: '2026-12-01' },
  });
  const caption = '2026-11-15 to 2026-12-01 (exclusive), UTC. Weekly contributors.';
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        report,
        caption,
        format: 'svg',
        data: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        columns: [{ name: 'members', type: 'integer' }],
        rows: [{ members: 2 }],
        truncated: false,
        duration_ms: 4,
      }),
    ),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await screen.findByText('ran in 4 ms · 1 row');
  expect(
    screen.getByRole('heading', { name: report.name, level: 2 }).parentElement?.parentElement,
  ).toHaveTextContent(caption);
  await user.click(screen.getByRole('button', { name: 'Report actions' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit report' }));
  expect(screen.getByRole('textbox', { name: 'Definition' })).toHaveValue(report.description);
});

it('filters by tag, stars privately and opens the starred preview', async () => {
  let report = pinnedReport({
    name: 'Growth',
    tags: ['Review'],
    via_agent: true,
    created_by: 'api:1',
    pinned: false,
  });
  const calls: unknown[] = [];
  server.use(
    http.get('/v1/reports', () =>
      HttpResponse.json({ reports: [report, pinnedReport({ id: 'r2', name: 'Replies' })] }),
    ),
    http.patch('/v1/reports/:id', async ({ request }) => {
      const patch = (await request.json()) as Partial<Report>;
      calls.push(patch);
      report = { ...report, ...patch };
      return HttpResponse.json(report);
    }),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
  );
  const { user } = mountAt('/reports');
  await screen.findByText(/API key via agent/);
  await user.click(screen.getByRole('button', { name: 'Tags' }));
  await user.click(await screen.findByRole('menuitem', { name: /Review/ }));
  expect(screen.queryByText('Replies')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Star Growth' }));
  await user.click(await screen.findByRole('button', { name: 'Starred 1' }));
  expect(await screen.findByRole('heading', { name: 'Your starred reports' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Growth' })).toHaveAttribute('href', '/reports?open=r1');
  expect(calls).toEqual([{ starred: true }]);
});

it('adds new shared tags in bulk and removes a single tag without changing the others', async () => {
  const reports = [
    pinnedReport({ name: 'Growth', tags: ['Growth'] }),
    pinnedReport({ id: 'r2', name: 'Replies' }),
  ];
  const calls: unknown[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports })),
    http.patch('/v1/reports/:id', async ({ params, request }) => {
      const report = reports.find((r) => r.id === params.id);
      if (!report) throw new Error('Unknown report');
      const patch = (await request.json()) as { remove_tags?: string[]; add_tags?: string[] };
      // A colleague tags the second report while the first request is in flight.
      if (!calls.length) reports[1]?.tags.push('Board');
      calls.push(patch);
      report.tags = [
        ...report.tags.filter((t) => !patch.remove_tags?.includes(t)),
        ...(patch.add_tags ?? []),
      ];
      return HttpResponse.json(report);
    }),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
  );
  const { user } = mountAt('/reports');
  await user.click(await screen.findByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('button', { name: 'Select all' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 2 reports' }));
  await screen.findByText('Tags added to 2 reports.');
  expect(calls).toEqual([{ add_tags: ['Weekly'] }, { add_tags: ['Weekly'] }]);
  await user.click(screen.getByRole('button', { name: 'Replies' }));
  await user.click(await screen.findByRole('button', { name: 'Edit tags' }));
  await user.click(screen.getByRole('button', { name: 'Remove tag Weekly' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'gro');
  await user.click(screen.getByRole('checkbox', { name: 'Growth' }));
  expect(screen.getByRole('button', { name: 'Save tags' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Remove tag Growth' }));
  await user.click(screen.getByRole('button', { name: 'Save tags' }));
  await screen.findByText('Report tags saved.');
  expect(calls[2]).toEqual({ remove_tags: ['Weekly'] });
  expect(reports[1]?.tags).toEqual(['Board']);
  expect(reports[0]?.tags).toEqual(['Growth', 'Weekly']);
});

it('retries only the reports still in the Untagged selection after a partial failure', async () => {
  const reports = [pinnedReport({ name: 'Growth' }), pinnedReport({ id: 'r2', name: 'Replies' })];
  const calls: string[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports })),
    http.patch('/v1/reports/:id', ({ params }) => {
      const report = reports.find((r) => r.id === params.id);
      if (!report) throw new Error('Unknown report');
      calls.push(report.id);
      if (calls.length === 2) return HttpResponse.json({ message: 'Retry' }, { status: 409 });
      report.tags = ['Weekly'];
      return HttpResponse.json(report);
    }),
  );
  const { user } = mountAt('/reports');
  await user.click(await screen.findByRole('button', { name: 'Tags' }));
  await user.click(await screen.findByRole('menuitemradio', { name: /Untagged/ }));
  await user.click(screen.getByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('button', { name: 'Select all' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 2 reports' }));
  await screen.findByText(/Updated 1 of 2 reports/);
  expect(screen.queryByRole('checkbox', { name: 'Select Growth' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 1 report' }));
  await screen.findByText('Report tags saved.');
  expect(calls).toEqual(['r1', 'r2', 'r2']);
});

// Simulate the older server's wording to ensure the UI uses structured details.
const tagLimitResponse = () =>
  HttpResponse.json(
    {
      error: {
        code: 'USAGE',
        message: 'invalid input: tags: Too big: expected array to have <=20 items',
        details: [{ code: 'too_big', path: ['tags'], maximum: 20 }],
      },
    },
    { status: 400 },
  );

it('clears the single-report limit warning when the tag selection changes', async () => {
  const report = pinnedReport({
    name: 'Growth',
    tags: Array.from({ length: 19 }, (_, i) => String(i)),
  });
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
    http.patch('/v1/reports/:id', () => {
      report.tags.push('Agent');
      return tagLimitResponse();
    }),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tags' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  await user.click(screen.getByRole('button', { name: 'Save tags' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    '“Growth” would exceed 20 tags. Remove a tag and try again.',
  );
  await user.click(screen.getByRole('button', { name: 'Remove tag 0' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: 'Save tags' })).toBeEnabled();
});

it('shows one actionable warning when another writer fills a report during a batch', async () => {
  const reports = [
    pinnedReport({ name: 'Growth' }),
    pinnedReport({ id: 'r2', name: 'Replies' }),
    pinnedReport({ id: 'r3', name: 'Visits' }),
  ];
  const calls: string[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports })),
    http.patch('/v1/reports/:id', ({ params }) => {
      const report = reports.find((r) => r.id === params.id);
      if (!report) throw new Error('Unknown report');
      calls.push(report.id);
      if (report.id === 'r2') {
        report.tags = Array.from({ length: 20 }, (_, i) => String(i));
        return tagLimitResponse();
      }
      report.tags = ['Weekly'];
      return HttpResponse.json(report);
    }),
  );
  const { user } = mountAt('/reports');
  await user.click(await screen.findByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('button', { name: 'Select all' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 3 reports' }));
  await screen.findByText(/Updated 1 of 3 reports/);
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Updated 1 of 3 reports. “Replies” already has 20 tags. Deselect this report to continue.',
  );
  expect(calls).toEqual(['r1', 'r2']);
  expect(screen.getByRole('button', { name: 'Add 1 tag to 3 reports' })).toBeDisabled();
  await user.click(screen.getByRole('checkbox', { name: 'Select Replies' }));
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 2 reports' }));
  await screen.findByText('Tags added to 2 reports.');
  expect(calls).toEqual(['r1', 'r2', 'r1', 'r3']);
});

it('checks the combined tag limit before starting a batch', async () => {
  const full = pinnedReport({
    name: 'Growth',
    tags: Array.from({ length: 20 }, (_, i) => String(i)),
  });
  server.use(http.get('/v1/reports', () => HttpResponse.json({ reports: [full] })));
  const { user } = mountAt('/reports');
  await user.click(await screen.findByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('button', { name: 'Growth' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  expect(screen.getByRole('alert')).toHaveTextContent(
    '“Growth” already has 20 tags. Edit its tags to remove one before adding another.',
  );
  expect(screen.getByRole('button', { name: 'Add 1 tag to 1 report' })).toBeDisabled();
});

it('keeps a tag somebody else added while a single report’s tag editor was open', async () => {
  const report = pinnedReport({ name: 'Growth', tags: ['Growth', 'Weekly'] });
  const calls: unknown[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.patch('/v1/reports/:id', async ({ request }) => {
      const patch = (await request.json()) as { remove_tags?: string[]; add_tags?: string[] };
      calls.push(patch);
      report.tags = [
        ...report.tags.filter((t) => !patch.remove_tags?.includes(t)),
        ...(patch.add_tags ?? []),
      ];
      return HttpResponse.json(report);
    }),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tags' }));
  // An agent files the report under another tag after the editor opened.
  report.tags = [...report.tags, 'Agent'];
  await user.click(screen.getByRole('button', { name: 'Remove tag Weekly' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Board{Enter}');
  await user.click(screen.getByRole('button', { name: 'Save tags' }));
  await screen.findByText('Report tags saved.');
  expect(calls).toEqual([{ remove_tags: ['Weekly'], add_tags: ['Board'] }]);
  expect(report.tags).toEqual(['Growth', 'Agent', 'Board']);
});

it('sends only additions when a single edit removes nothing', async () => {
  const report = pinnedReport({ name: 'Growth', tags: ['Growth'] });
  const calls: unknown[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.patch('/v1/reports/:id', async ({ request }) => {
      calls.push(await request.json());
      return HttpResponse.json(report);
    }),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await user.click(await screen.findByRole('button', { name: 'Edit tags' }));
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Board{Enter}');
  await user.click(screen.getByRole('button', { name: 'Save tags' }));
  await screen.findByText('Report tags saved.');
  expect(calls).toEqual([{ add_tags: ['Board'] }]);
});

it('selects only the reports on screen and never tags rows past the page', async () => {
  const reports = Array.from({ length: 45 }, (_, i) =>
    pinnedReport({ id: `r${i}`, name: `Report ${String(i).padStart(2, '0')}`, pinned: false }),
  );
  const calls: string[] = [];
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports })),
    http.patch('/v1/reports/:id', ({ params }) => {
      calls.push(String(params.id));
      return HttpResponse.json(reports.find((r) => r.id === params.id));
    }),
  );
  const { user } = mountAt('/reports');
  await user.click(await screen.findByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('button', { name: 'Select all' }));
  expect(screen.getByText('40 selected')).toBeVisible();
  expect(screen.getAllByRole('checkbox', { name: /^Select Report/ })).toHaveLength(40);
  await user.type(screen.getByRole('searchbox', { name: 'Find or create a tag' }), 'Weekly{Enter}');
  await user.click(screen.getByRole('button', { name: 'Add 1 tag to 40 reports' }));
  await screen.findByText('Tags added to 40 reports.');
  expect(calls).toHaveLength(40);
  expect(calls).not.toContain('r44');
});

it.each([
  { cast: '$1::timestamptz', defaultKey: 'active-weekly', label: 'Start date' },
  { cast: 'CAST($1 AS date)', defaultKey: null, label: 'Date 1' },
  { cast: '($1)::"date"', defaultKey: null, label: 'Date 1' },
  { cast: '($1)::timestamp', defaultKey: null, label: 'Date 1' },
  { cast: 'extract(year from ($1)::date)', defaultKey: null, label: 'Date 1' },
  { cast: '$1 :: DATE', defaultKey: null, label: 'Date 1' },
])(
  'preserves empty text and restores a $cast parameter to its default',
  async ({ cast, defaultKey, label }) => {
    const report = pinnedReport({
      id: 'a1000000-0000-4000-8000-000000000011',
      chart: null,
      default_key: defaultKey,
      sql: `select coalesce(${cast}, current_date), $2::text, '$2::date' as example,
        lower($3)::date as converted, "lower"($4)::date as quoted /* $2::date */`,
      params: { 1: null, 2: 'active', 3: '2026-01-01', 4: '2026-02-01' },
    });
    const calls: unknown[] = [];
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
      http.post('/v1/reports/:id/run', async ({ request }) => {
        calls.push(await request.json());
        return HttpResponse.json({
          report,
          format: 'json',
          rows: [{ n: 1 }],
          columns: [{ name: 'n', type: 'integer' }],
          truncated: false,
          duration_ms: 4,
        });
      }),
    );
    const { user } = mountAt(`/reports?open=${report.id}`);
    await screen.findByText('ran in 4 ms · 1 row');
    const date = screen.getByRole('textbox', { name: label });
    expect(date).toHaveAttribute('placeholder', 'YYYY-MM-DD');
    expect(screen.getByRole('textbox', { name: 'Parameter 3' })).not.toHaveAttribute('placeholder');
    expect(screen.getByRole('textbox', { name: 'Parameter 4' })).not.toHaveAttribute('placeholder');
    await user.type(date, '2026-11-01');
    await user.clear(date);
    await user.clear(screen.getByRole('textbox', { name: 'Parameter 2' }));
    await user.click(screen.getByRole('button', { name: 'Run report' }));
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    expect(calls.at(-1)).toMatchObject({ params: { 1: null, 2: '' } });
  },
);

it('refuses a start date that is not before the excluded end date', async () => {
  const report = pinnedReport({
    id: 'a1000000-0000-4000-8000-000000000012',
    chart: null,
    default_key: 'active_members_weekly',
    sql: 'select $1::date, $2::date',
    params: { 1: null, 2: null },
  });
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        report,
        format: 'json',
        rows: [{ n: 1 }],
        columns: [{ name: 'n', type: 'integer' }],
        truncated: false,
        duration_ms: 4,
      }),
    ),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await screen.findByText('ran in 4 ms · 1 row');
  const start = screen.getByRole('textbox', { name: 'Start date' });
  const end = screen.getByRole('textbox', { name: 'End date (exclusive)' });
  const run = screen.getByRole('button', { name: 'Run report' });
  await user.type(start, '2026-12-01');
  expect(run).toBeEnabled();
  await user.type(end, '2026-12-01');
  expect(screen.getByText('The start date must be before the end date.')).toBeVisible();
  expect(run).toBeDisabled();
  await user.clear(end);
  await user.type(end, '2026-12-02');
  expect(screen.queryByText('The start date must be before the end date.')).toBeNull();
  expect(run).toBeEnabled();
  // Unpadded days are accepted, and compared as days rather than as text.
  for (const [from, to, refused] of [
    ['2026-2-01', '2026-10-01', false],
    ['2026-10-01', '2026-2-01', true],
  ] as const) {
    await user.clear(start);
    await user.type(start, from);
    await user.clear(end);
    await user.type(end, to);
    expect(screen.queryByText('The start date must be before the end date.') !== null).toBe(
      refused,
    );
  }
});
