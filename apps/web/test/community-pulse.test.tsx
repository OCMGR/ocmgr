import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Stats } from '../src/api/client.js';
import { deferredResponse, mountAt } from './render.js';
import { reset, STATS, server } from './server.js';

const sample = (): NonNullable<Stats['pulse']> => ({
  asOf: new Date().toISOString(),
  since: new Date(Date.now() - 28 * 86400_000).toISOString(),
  windowMinutes: 40320,
  activeMembers: 4,
  events: 3,
  previousEvents: 0,
  mappedMembers: 3,
  countries: 1,
  histogram: [...Array<number>(29).fill(0), 3],
  sources: [{ source: 'github', events: 3, lastEventAt: new Date().toISOString() }],
  locations: [
    {
      key: 'london',
      label: 'London area, GB',
      country: 'GB',
      latitude: 52,
      longitude: 0,
      precision: 'city',
      members: 3,
    },
  ],
  recentEvents: [
    {
      tags: [],
      tone: null,
      toneCalibrated: false,
      id: 'event-1',
      memberId: 'person-1',
      identityId: 'identity-1',
      actor: 'github:ada',
      actorName: 'Ada Lovelace',
      source: 'github',
      type: 'pull_request',
      occurredAt: new Date().toISOString(),
    },
  ],
});
beforeEach(() => reset());
describe('Reports community pulse', () => {
  it('explains an empty map without disclosing cities below the privacy threshold', async () => {
    const pulse = sample();
    pulse.mappedMembers = 2;
    pulse.locations = pulse.locations.map((area) => ({ ...area, members: 2 }));
    server.use(http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse })));
    mountAt('/reports');
    expect(
      await screen.findByText('Cities appear on the map when at least 3 members are active there.'),
    ).toBeVisible();
    expect(screen.queryByText(/London area/)).toBeNull();
    expect(screen.queryByText('View locations and member counts')).toBeNull();
  });

  it('shows an adaptive window and honest coverage, freezes snapshots and filters on the server', async () => {
    let calls = 0;
    const sources: (string | null)[] = [];
    server.use(
      http.get('/v1/stats', ({ request }) => {
        const url = new URL(request.url);
        if (!url.searchParams.has('pulse')) return HttpResponse.json(STATS);
        sources.push(url.searchParams.get('source'));
        calls++;
        const pulse = sample();
        pulse.events = calls === 1 ? 3 : 9;
        return HttpResponse.json({ ...STATS, pulse });
      }),
    );
    const { user, queryClient, router } = mountAt('/reports');
    await screen.findByText('Ada Lovelace');
    expect(screen.getByText('Community activity in the last 28 days')).toBeVisible();
    expect(screen.getByRole('img', { name: /3 events across 30 equal intervals/ })).toBeVisible();
    for (const gone of [
      /^Auto/,
      /Realtime overview/,
      /Team excluded/,
      /People with recorded activity/,
      /No previous-period comparison/,
      /members with a mapped location/,
      /active members mapped/,
      /Circle size/,
      /Natural Earth/,
      /Checks for new activity/,
    ]) {
      expect(screen.queryByText(gone), String(gone)).toBeNull();
    }
    await user.click(await screen.findByText('View locations and member counts'));
    expect(screen.getByRole('list', { name: 'Mapped locations' })).toHaveTextContent(
      'London area, GB: 3 active members · Approximate city area',
    );
    await user.click(screen.getByRole('button', { name: 'Pause updates' }));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['stats', 'pulse'] });
    });
    expect(calls).toBe(1);
    expect(screen.getByText('Snapshot paused.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Resume updates' }));
    await waitFor(() => expect(calls).toBe(2));
    await user.selectOptions(screen.getByLabelText('Activity source'), 'github');
    await waitFor(() => expect(sources.at(-1)).toBe('github'));
    await user.click(
      within(screen.getByRole('region', { name: 'Recent activity' })).getByRole('link', {
        name: /View all activity/,
      }),
    );
    expect(await screen.findByRole('button', { name: /Needs a reply [1-9]/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
    expect(router.state.location.search).toMatchObject({ source: 'github', view: 'all' });
  });
  it.each([
    [7, '-13%'],
    [9, '+13%'],
  ] as const)('rounds a move from eight events to %i symmetrically', async (events, label) => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          pulse: { ...sample(), windowMinutes: 1440, events, previousEvents: 8 },
        }),
      ),
    );
    mountAt('/reports');
    expect(await screen.findByText(`${label} vs previous day`)).toBeVisible();
  });

  it('rounds source shares up at exact half points', async () => {
    const pulse = sample();
    pulse.events = 40;
    pulse.sources = [
      { source: 'github', events: 23, lastEventAt: pulse.asOf },
      { source: 'slack', events: 17, lastEventAt: pulse.asOf },
    ];
    server.use(http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse })));
    mountAt('/reports');
    const sources = within(await screen.findByRole('region', { name: 'Sources' }));
    expect(await sources.findByText('58%')).toBeVisible();
    expect(sources.getByText('43%')).toBeVisible();
  });

  it('says "the last day" for a one-day window', async () => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          pulse: { ...sample(), windowMinutes: 1440, previousEvents: 2 },
        }),
      ),
    );
    mountAt('/reports');
    expect(await screen.findByText('Community activity in the last day')).toBeVisible();
    expect(screen.getByText('+50% vs previous day')).toBeVisible();
    expect(screen.getByText('1 day ago')).toBeVisible();
  });

  it('uses the emitted source for recipe filters and sync times', async () => {
    const syncedAt = new Date().toISOString();
    const requests: (string | null)[] = [];
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'piece', kind: 'piece:posthog', lastSuccessAt: syncedAt },
            { id: 'export', kind: 'slack-export', lastSuccessAt: syncedAt },
            { id: 'fixture', kind: 'fixture-github', lastSuccessAt: syncedAt },
          ],
        }),
      ),
      http.get('/v1/stats', ({ request }) => {
        requests.push(new URL(request.url).searchParams.get('source'));
        return HttpResponse.json({ ...STATS, pulse: { ...sample(), sources: [] } });
      }),
    );
    const { user } = mountAt('/reports');
    const sources = await screen.findByRole('region', { name: 'Sources' });
    await within(sources).findByRole('button', { name: 'Push API' });
    expect(within(sources).getAllByTitle(`Last source sync: ${syncedAt}`)).toHaveLength(3);
    expect(screen.queryByRole('option', { name: 'posthog' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'fixture-github' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('Activity source'), 'generic');
    await waitFor(() => expect(requests.at(-1)).toBe('generic'));
    expect(screen.getByLabelText('Activity source')).toHaveValue('generic');
  });
  it('leaves provenance connections out of the source lines', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            { id: 'gh', kind: 'github', internal: false },
            // Hand-added and pushed people are provenance, not sources.
            { id: 'manual', kind: 'self', name: 'manual', internal: true },
            { id: 'api', kind: 'piece:clay', name: 'api:clay', internal: true },
          ],
        }),
      ),
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          // `workspace_stats` reports hand-added and pushed accounts under
          // `provenance`, never as a source kind.
          identities: { total: 3, bySource: { github: 1 }, provenance: 2, accounts: 1 },
          pulse: { ...sample(), sources: [] },
        }),
      ),
    );
    mountAt('/reports');
    const sources = await screen.findByRole('region', { name: 'Sources' });
    await within(sources).findByRole('button', { name: 'GitHub' });
    expect(within(sources).queryByRole('button', { name: 'Added by hand' })).toBeNull();
    expect(within(sources).queryByRole('button', { name: 'Push API' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Added by hand' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Push API' })).toBeNull();
  });
  it('distinguishes an empty community from an unavailable snapshot', async () => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({
          ...STATS,
          pulse: {
            ...sample(),
            events: 0,
            activeMembers: 0,
            mappedMembers: 0,
            countries: 0,
            histogram: Array<number>(30).fill(0),
            locations: [],
            sources: [],
            recentEvents: [],
          },
        }),
      ),
    );
    mountAt('/reports');
    expect(await screen.findByText('No community activity in the last 28 days.')).toBeVisible();
    expect(screen.getByText(/New activity will appear here/)).toBeVisible();
  });
  it('offers retry instead of reporting zero when a snapshot fails', async () => {
    server.use(
      http.get('/v1/stats', ({ request }) =>
        new URL(request.url).searchParams.has('pulse')
          ? HttpResponse.json(
              { error: { code: 'DATABASE', message: 'Database unavailable' } },
              { status: 503 },
            )
          : HttpResponse.json(STATS),
      ),
    );
    mountAt('/reports');
    expect(await screen.findByRole('alert')).toHaveTextContent('Database unavailable');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByText('No community activity in the last 28 days.')).toBeNull();
  });

  it('keeps the last snapshot on screen, greyed, while a new source loads', async () => {
    const pending = deferredResponse();
    server.use(
      http.get('/v1/stats', async ({ request }) => {
        const url = new URL(request.url);
        if (!url.searchParams.has('pulse')) return HttpResponse.json(STATS);
        if (url.searchParams.get('source') === 'github') {
          await pending.promise;
          return HttpResponse.json({ ...STATS, pulse: { ...sample(), activeMembers: 2 } });
        }
        return HttpResponse.json({ ...STATS, pulse: { ...sample(), activeMembers: 4, events: 3 } });
      }),
    );
    const { user } = mountAt('/reports');
    await screen.findByText('Ada Lovelace');
    const figures = screen.getByRole('region', { name: 'Community figures' });
    expect(figures).toHaveAttribute('aria-busy', 'false');
    await user.selectOptions(screen.getByLabelText('Activity source'), 'github');
    // Figures, histogram, map and activity list must stay visible while the
    // next window loads.
    await waitFor(() => expect(figures).toHaveAttribute('aria-busy', 'true'));
    expect(within(figures).getByText('4')).toBeVisible();
    expect(within(figures).queryByText('—')).toBeNull();
    expect(screen.getByText('Updating…')).toBeVisible();
    const pause = screen.getByRole('button', { name: 'Pause updates' });
    expect(pause).toBeDisabled();
    await user.click(pause);
    expect(screen.getByRole('list', { name: 'Mapped locations' })).toBeInTheDocument();
    expect(screen.getByText('Ada Lovelace')).toBeVisible();
    act(() => pending.resolve());
    await waitFor(() => expect(figures).toHaveAttribute('aria-busy', 'false'));
    expect(within(figures).getByText('2')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Pause updates' })).toBeEnabled();
  });

  it('shows large figures and the change in full', async () => {
    const pulse = { ...sample(), activeMembers: 1284302, events: 9217000, previousEvents: 8450000 };
    server.use(http.get('/v1/stats', () => HttpResponse.json({ ...STATS, pulse })));
    mountAt('/reports');
    const figures = within(await screen.findByLabelText('Community figures', { selector: 'dl' }));
    expect(await figures.findByText('1,284,302')).toBeVisible();
    expect(figures.getByText('9,217,000')).toBeVisible();
    // The change goes under its number when both do not fit on one line.
    expect(figures.getByText('+9% vs previous 28 days').parentElement).toHaveClass('flex-wrap');
  });
});
