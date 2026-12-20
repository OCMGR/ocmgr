import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, renderHook, screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { useCanWrite } from '../src/api/permissions.js';
import { SESSION_KEY } from '../src/api/session.js';
import { mountAt } from './render.js';
import { ORGANISATIONS, recorded, reset, STATS, server, setAuth } from './server.js';

beforeEach(() => {
  reset();
  setAuth({ role: 'viewer' });
});

it.each(['owner', 'member', 'viewer', undefined] as const)(
  'write permission follows the live session role %s',
  (role) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(SESSION_KEY, {
      signedIn: true,
      activeWorkspaceId: 'ws',
      workspaces: [{ id: 'ws', role }],
    });
    const hook = renderHook(useCanWrite, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    expect(hook.result.current).toBe(role === 'owner' || role === 'member');
  },
);

it('shows tags and View only but hides creation and row writes, including a direct new URL', async () => {
  mountAt('/tags?new=true');
  expect(await screen.findByText('champion')).toBeVisible();
  expect(screen.getByText('View only')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'New tag' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit tag champion' })).toBeNull();
  expect(screen.queryByLabelText('Tag name')).toBeNull();
});

it('keeps segment reads available without creation', async () => {
  mountAt('/segments');
  await screen.findByText('View only');
  expect(screen.queryByRole('link', { name: 'New segment' })).toBeNull();
  expect(screen.queryByText('Templates:')).toBeNull();
});

it('cannot decide the review queue with its keyboard shortcut', async () => {
  mountAt('/review');
  await screen.findByText('Priya Raghunathan ↔ priyar');
  fireEvent.keyDown(window, { key: 'm' });
  expect(recorded.filter((r) => r.path.includes(':decide'))).toEqual([]);
  for (const button of screen.queryAllByRole('button', { name: /^Merge/ }))
    expect(button).toBeDisabled();
});

const report = {
  id: 'a1000000-0000-4000-8000-000000000001',
  name: 'Private report',
  description: 'Community counts',
  sql: 'select 1 as n',
  params: {},
  chart: null,
  pinned: false,
  default_key: null,
  created_by: 'system:',
  updated_at: '2026-09-15T00:00:00Z',
};

it('runs reports but hides pinning, editing, deletion and restoring defaults', async () => {
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: [report] })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({
        report,
        format: 'json',
        rows: [{ n: 1 }],
        columns: [{ name: 'n', type: 'integer' }],
        truncated: false,
        duration_ms: 42,
      }),
    ),
  );
  const { user } = mountAt(`/reports?open=${report.id}`);
  await screen.findByText('ran in 42 ms · 1 row');
  await user.click(screen.getByRole('button', { name: 'Run report' }));
  for (const name of ['Pin to Home', 'Edit report', 'Delete report', 'Restore defaults'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Report actions' })).toBeNull();
  expect(screen.getByRole('button', { name: 'CSV' })).toBeEnabled();
});

it('has no report creation control in an empty workspace', async () => {
  mountAt('/reports');
  await screen.findByText(/No reports yet/);
  expect(screen.queryByRole('button', { name: 'Restore defaults' })).toBeNull();
});

const link = {
  id: '11111111-1111-4111-8111-111111111111',
  host: 'goto.community',
  hostKind: 'pool',
  slug: 'demo',
  url: 'https://goto.community/demo',
  targetUrl: 'https://example.com',
  qrUrl: 'https://goto.community/demo/q',
  hasIcon: false,
  channel: 'newsletter',
  source: 'newsletter',
  campaign: null,
  note: 'Read this note',
  counts: { clicks: 12, uniqueClicks: 10, scans: 2, conversions: 0 },
  slugs: [],
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z',
  archivedAt: null,
  takenDownAt: null,
};
function mockLinks(empty = false) {
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({
        ...STATS,
        trackedLinks: { enabled: true, hosts: [{ host: link.host, kind: 'pool' }] },
      }),
    ),
    http.get('/v1/tracked-links', () =>
      HttpResponse.json({ links: empty ? [] : [link], nextCursor: null }),
    ),
    http.get('/v1/tracked-links/:id', () => HttpResponse.json(link)),
    http.get('/v1/tracked-links/:id/qr', () =>
      HttpResponse.json({ data: '<svg/>', mime_type: 'image/svg+xml' }),
    ),
  );
}
it.each([false, true])('blocks direct link creation, including empty list %s', async (empty) => {
  mockLinks(empty);
  const { user } = mountAt('/links?new=true');
  if (empty) {
    const page = await screen.findByTestId('links-empty');
    expect(within(page).queryByRole('button', { name: 'Create your first link' })).toBeNull();
  } else {
    const card = await screen.findByTestId('link-card');
    await user.click(within(card).getByRole('button', { name: /Actions/ }));
    expect(screen.getByRole('menuitem', { name: 'QR code' })).toBeVisible();
    for (const name of ['Edit', 'Duplicate', 'Archive'])
      expect(screen.queryByRole('menuitem', { name })).toBeNull();
  }
  expect(screen.queryByRole('button', { name: 'Create link' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('keeps link details readable without editing, duplication or minting recipients', async () => {
  mockLinks();
  mountAt(`/links/${link.id}`);
  expect(await screen.findByLabelText('Note')).toHaveValue('Read this note');
  expect(screen.getByLabelText('Note')).toBeDisabled();
  for (const name of ['Edit', 'Duplicate', 'Download CSV', 'Save note'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy link' })).toBeVisible();
});
it('reads organization sets and membership without creation, editing, refresh or archive', async () => {
  const set = { id: 'set-1', name: 'Growing', organisationCount: 2, evaluatedAt: null };
  server.use(
    http.get('/v1/organisation-sets', () => HttpResponse.json({ sets: [set], nextCursor: null })),
    http.get('/v1/organisation-sets/:id', () =>
      HttpResponse.json({ set, organisations: [], nextCursor: null }),
    ),
  );
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Saved sets' }));
  await user.click(await screen.findByRole('button', { name: 'View Growing' }));
  await screen.findByText('No organizations in this set.');
  for (const name of [
    'Edit Growing',
    'Refresh Growing',
    'Archive Growing',
    'Save set',
    'Preview set',
  ])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByLabelText('Set name')).toBeNull();
});
it('shows organization tags and fields without mutation controls', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...ORGANISATIONS[0],
        people: [],
        limit: 25,
        customFields: [{ key: 'plan', name: 'Plan', valueType: 'string', value: 'Enterprise' }],
      }),
    ),
  );
  const { user } = mountAt('/organisations/domain%3Alattice.com');
  const tags = await screen.findByTestId('organisation-tags');
  expect(tags).toHaveTextContent('Customer');
  expect(within(tags).queryByRole('button')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'More details' }));
  await screen.findByText('Enterprise');
  expect(screen.queryByRole('button', { name: 'Edit Plan' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear Plan' })).toBeNull();
  expect(screen.queryByLabelText('Organization field')).toBeNull();
  for (const name of ['Save field', 'Add note', 'Send to…'])
    expect(screen.queryByRole('button', { name })).toBeNull();
});
it('keeps merge history readable without undo controls', async () => {
  mountAt('/merges');
  await screen.findByText('Recent auto-merges');
  expect(screen.queryByRole('button', { name: 'Undo all of these' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Undo this merge' })).toBeNull();
});

it('keeps organization selection exports without bulk tagging', async () => {
  const { user } = mountAt('/organisations');
  await user.click(await screen.findByRole('checkbox', { name: 'Select loaded organizations' }));
  const bulk = await screen.findByRole('toolbar', { name: 'Bulk actions' });
  expect(within(bulk).queryByRole('button', { name: 'Tag' })).toBeNull();
  expect(within(bulk).getByRole('link', { name: 'Export CSV' })).toBeVisible();
});
it('blocks direct segment editing and member status writes while allowing selection exports', async () => {
  const { user } = mountAt('/segments?open=seg-1&tab=filter');
  await screen.findByRole('searchbox', { name: 'Search in this segment' });
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Status for / })).toBeNull();
  await user.click(await screen.findByRole('checkbox', { name: 'Select everyone on this page' }));
  const bulk = await screen.findByRole('region', { name: 'Bulk actions' });
  expect(within(bulk).getByRole('link', { name: 'Export selected' })).toBeVisible();
  expect(within(bulk).queryByRole('button', { name: 'Tag' })).toBeNull();
  expect(within(bulk).queryByRole('button', { name: 'Remove from segment' })).toBeNull();
  expect(screen.queryByLabelText('Snooze until')).toBeNull();
});
it('shows presence cohorts without offering to create a segment', async () => {
  const cohort = { count: 0, sample: [], filter: { all: [] } };
  server.use(
    http.get('/v1/presence/summary', () =>
      HttpResponse.json({
        from: '2026-11-01',
        to: '2026-11-22',
        people: 0,
        averageDay: 0,
        stickiness: 0,
        stickinessPrevious: 0,
        visitedWithoutContributing: 0,
        teamExcluded: 0,
        sources: [],
        cohorts: { regulars: cohort, lurkers: cohort, notObservedLately: cohort },
      }),
    ),
  );
  mountAt('/activity?view=presence');
  await screen.findByRole('region', { name: 'Regulars' });
  expect(screen.queryByRole('button', { name: 'Save as segment' })).toBeNull();
});
