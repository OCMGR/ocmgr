import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackedLink } from '../src/api/links.js';
import type { Report } from '../src/api/reports.js';
import { mountAt } from './render.js';
import { LINKS, recorded, reset, STATS, server, setAuth } from './server.js';

beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'share');
});

const reports: Report[] = Array.from({ length: 4 }, (_, index) => ({
  id: `a1000000-0000-4000-8000-00000000000${index + 1}`,
  name: `Community report ${index + 1}`,
  description: 'Weekly, last 12 weeks',
  sql: 'select 1',
  params: {},
  chart: { mark: 'line' },
  pinned: index < 2,
  default_key: null,
  created_by: 'system:',
  starred: false,
  tags: [],
  via_agent: false,
  created_by_label: 'Datum default',
  chart_type: 'Line chart',
  updated_at: '2026-12-01T00:00:00Z',
}));

const link: TrackedLink = {
  id: '11111111-1111-4111-8111-111111111111',
  host: 'goto.community',
  hostKind: 'pool',
  slug: 'january',
  url: 'https://goto.community/january',
  qrUrl: 'https://goto.community/january/q',
  targetUrl: 'https://lu.ma/january',
  finalUrl: 'https://lu.ma/january',
  hasIcon: false,
  channel: 'newsletter',
  source: 'newsletter',
  campaign: 'January meetup',
  content: null,
  utm: {
    source: 'newsletter',
    medium: 'newsletter',
    campaign: 'January meetup',
    content: 'january',
    term: null,
  },
  utmPolicy: 'append',
  passClickToken: false,
  communityEventId: null,
  note: null,
  slugs: [],
  counts: { clicks: 612, uniqueClicks: 500, scans: 12, conversions: 38 },
  createdAt: '2026-12-02T12:00:00Z',
  updatedAt: '2026-12-02T12:00:00Z',
  archivedAt: null,
  takenDownAt: null,
  takenDownReason: null,
};
function mockLinks() {
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({
        ...STATS,
        trackedLinks: { enabled: true, hosts: [{ host: 'goto.community', kind: 'pool' }] },
      }),
    ),
    http.get('/v1/tracked-links', () =>
      HttpResponse.json({
        links: [
          {
            ...link,
            id: '22222222-2222-4222-8222-222222222222',
            campaign: 'Earlier newsletter',
            counts: { ...link.counts, conversions: 2 },
          },
          link,
        ],
        nextCursor: null,
      }),
    ),
    http.get('/v1/tracked-links/:id', () => HttpResponse.json(link)),
    http.get('/v1/tracked-links/:id/qr', () =>
      HttpResponse.json({ data: '<svg xmlns="http://www.w3.org/2000/svg"/>', format: 'svg' }),
    ),
  );
}

describe('phone insight screens', () => {
  it('renders a bounded set of saved report charts, expands it, and shares the report URL', async () => {
    const runs: string[] = [];
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports })),
      http.post('/v1/reports/:id/run', async ({ params, request }) => {
        runs.push(String(params.id));
        expect(await request.json()).toMatchObject({ format: 'svg', compact: true });
        return HttpResponse.json({
          rows: [{ n: 1 }],
          columns: [{ name: 'n' }],
          duration_ms: 1,
          data: '<svg xmlns="http://www.w3.org/2000/svg"/>',
          truncated: false,
        });
      }),
    );
    const { user } = mountAt('/reports');
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const saved = await screen.findByRole('complementary', { name: 'Saved reports' });
    await within(saved).findByRole('img', { name: 'Community report 1' });
    expect(screen.getByText('2 pinned to Home · tap a chart to share it')).toBeInTheDocument();
    await waitFor(() => expect(runs).toHaveLength(3));
    expect(within(saved).queryByRole('button', { name: 'Share Community report 4' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Run report' })).toBeNull();
    await user.click(within(saved).getByRole('button', { name: 'Share Community report 1' }));
    expect(copy).toHaveBeenCalledWith(`${window.location.origin}/reports?open=${reports[0]?.id}`);
    await user.click(within(saved).getByRole('button', { name: '1 more report' }));
    await within(saved).findByRole('img', { name: 'Community report 4' });
    expect(runs).toHaveLength(4);
  });

  it('puts the shared report first without running the whole library', async () => {
    const runs: string[] = [];
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports })),
      http.post('/v1/reports/:id/run', ({ params }) => {
        runs.push(String(params.id));
        return HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false });
      }),
    );
    mountAt(`/reports?open=${reports[3]?.id}`);
    const saved = await screen.findByRole('complementary', { name: 'Saved reports' });
    await within(saved).findByRole('button', { name: 'Share Community report 4' });
    const cards = within(saved).getAllByRole('button', { name: /^Share Community report/ });
    expect(cards).toHaveLength(3);
    expect(cards[0]).toHaveAccessibleName('Share Community report 4');
    await waitFor(() =>
      expect(runs.sort()).toEqual([reports[0]?.id, reports[1]?.id, reports[3]?.id]),
    );
  });

  it('keeps a failed report card readable without mounting the editor', async () => {
    server.use(
      http.get('/v1/reports', () => HttpResponse.json({ reports: reports.slice(0, 1) })),
      http.post('/v1/reports/:id/run', () =>
        HttpResponse.json(
          { error: { code: 'USAGE', message: 'Report unavailable' } },
          { status: 400 },
        ),
      ),
    );
    mountAt(`/reports?open=${reports[0]?.id}`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Report unavailable');
    expect(screen.getByRole('button', { name: 'Share Community report 1' })).toHaveTextContent(
      'Weekly, last 12 weeks',
    );
    expect(screen.queryByRole('button', { name: 'Run report' })).toBeNull();
  });

  it('groups automatic merges with real evidence and undoes the selected weak link', async () => {
    let filter: URLSearchParams | undefined;
    server.use(
      http.get('/v1/links', ({ request }) => {
        filter = new URL(request.url).searchParams;
        return HttpResponse.json({
          links: [LINKS[0], { ...LINKS[1], method: 'deterministic:verified_email', confidence: 1 }],
          total: 2,
        });
      }),
    );
    const { user } = mountAt('/merges');
    await screen.findByText('Same verified email · 1');
    expect(screen.getByText('Worth a look · 1')).toBeInTheDocument();
    expect(
      screen.getByText('2 made automatically in the last 7 days · weakest first'),
    ).toBeInTheDocument();
    expect(filter?.get('max_confidence')).toBeNull();
    expect(filter?.get('order')).toBe('weakest');
    expect(
      screen.getByText('handle equal after normalisation · Slack, GitHub'),
    ).toBeInTheDocument();
    const undo = screen
      .getAllByRole('button', { name: 'Undo' })
      .find((button) => !button.classList.contains('hidden'));
    expect(undo).toBeDefined();
    await user.click(undo as HTMLElement);
    await waitFor(() =>
      expect(
        recorded.some(
          (request) => request.method === 'DELETE' && request.path === '/v1/links/link-1',
        ),
      ).toBe(true),
    );
    expect(await screen.findByText('Merge undone.')).toBeInTheDocument();
  });

  it('ranks loaded links by conversions, shows their short URLs, and opens the same detail route', async () => {
    mockLinks();
    const { user, router } = mountAt('/links');
    const list = await screen.findByRole('list', { name: 'Links' });
    const rows = within(list).getAllByTestId('link-card');
    expect(rows[0]).toHaveTextContent('January meetup');
    expect(rows[0]).toHaveTextContent('goto.community/january');
    expect(rows[0]).toHaveTextContent('38 conversions');
    expect(rows[0]).toHaveTextContent('612 clicks');
    expect(screen.getByText('40 conversions · 2 loaded links · all time')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New' })).toBeInTheDocument();
    await user.click(within(rows[0] as HTMLElement).getByRole('link', { name: 'January meetup' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/links/${link.id}`));
  });

  it('copies, shares, and opens the existing QR sheet from the link hero', async () => {
    mockLinks();
    const { user } = mountAt(`/links/${link.id}`);
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(copy).toHaveBeenCalledWith(link.url);
    await user.click(screen.getByRole('button', { name: 'Share' }));
    expect(copy).toHaveBeenCalledTimes(2);
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    await user.click(screen.getByRole('button', { name: 'Share' }));
    expect(share).toHaveBeenCalledWith({ title: 'January meetup', url: link.url });
    share.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
    await user.click(screen.getByRole('button', { name: 'Share' }));
    expect(copy).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('region', { name: 'Counts' })).toHaveTextContent('Conversions38');
    await user.click(screen.getByRole('button', { name: 'QR code' }));
    const sheet = await screen.findByRole('dialog', { name: 'goto.community/january' });
    expect(
      await within(sheet).findByRole('img', { name: 'QR code for goto.community/january' }),
    ).toBeInTheDocument();
    expect(within(sheet).getByRole('button', { name: 'Download PNG' })).toBeInTheDocument();
  });

  it('keeps write actions unavailable to phone viewers', async () => {
    mockLinks();
    setAuth({ role: 'viewer' });
    mountAt(`/links/${link.id}`);
    await screen.findByRole('button', { name: 'Share' });
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Duplicate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
  });
});

it('finds a report beyond the first mobile page using its tag or star', async () => {
  const items = reports.map((r, index) => ({
    ...r,
    starred: index === 3,
    tags: index === 3 ? ['Weekly review'] : [],
  }));
  server.use(
    http.get('/v1/reports', () => HttpResponse.json({ reports: items })),
    http.post('/v1/reports/:id/run', () =>
      HttpResponse.json({ rows: [], columns: [], duration_ms: 1, truncated: false }),
    ),
  );
  const { user } = mountAt('/reports');
  const saved = await screen.findByRole('complementary', { name: 'Saved reports' });
  await within(saved).findByRole('button', { name: 'Share Community report 1' });
  await user.click(within(saved).getByRole('button', { name: 'Tags' }));
  await user.click(await screen.findByRole('menuitem', { name: /Weekly review/ }));
  expect(within(saved).getByRole('button', { name: 'Share Community report 4' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Remove filter: Weekly review' }));
  await user.click(within(saved).getByRole('button', { name: 'Starred 1' }));
  expect(within(saved).getAllByRole('button', { name: /^Share Community/ })).toHaveLength(1);
});
