/**
 * Presence is Activity's second view: what the community has been doing,
 * measured by when people were seen rather than what they contributed.
 * `?view=presence` makes it linkable, and `/presence` redirects there.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { PresenceChart, windowDays } from '../src/screens/Presence.js';
import { mountAt } from './render.js';
import { recorded, reset, server } from './server.js';

const PRESENCE = {
  from: '2026-09-01',
  to: '2026-09-12',
  sources: [
    {
      connectionId: 'source-1',
      enabled: true,
      mode: 'discourse',
      host: 'forum.example.com',
      lastSuccessAt: null,
      lastError: 'Permission unavailable',
      coverage: 'Observed days only',
    },
  ],
  /** The whole window, not the page: two days with somebody on them, one row. */
  perDay: [
    { day: '2026-09-01', members: 2 },
    { day: '2026-09-04', members: 1 },
  ],
  days: [
    {
      day: '2026-09-01',
      connectionId: 'source-1',
      memberId: 'mem-1',
      name: 'Quiet member',
      bases: ['last_seen'],
      firstAt: null,
      lastAt: null,
      daysVisited: 1,
      contributions: 0,
    },
  ],
};

beforeEach(() => {
  reset();
  server.use(http.get('/v1/presence', () => HttpResponse.json(PRESENCE)));
});

it('advances a rolling Presence window when the tab wakes after UTC midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-31T23:58:00Z'));
    const visits: URLSearchParams[] = [];
    server.use(
      http.get('/v1/presence', ({ request }) => {
        visits.push(new URL(request.url).searchParams);
        return HttpResponse.json(PRESENCE);
      }),
    );
    mountAt('/activity?view=presence&member=018f0000-0000-7000-8000-000000000010');
    await waitFor(() => expect(visits.at(-1)?.get('to')).toBe('2026-12-31'));
    vi.setSystemTime(new Date('2027-01-01T00:05:00Z'));
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(visits.at(-1)?.get('to')).toBe('2027-01-01'));
    expect(visits.at(-1)?.get('from')).toBe('2026-12-03');
  } finally {
    vi.useRealTimers();
  }
});

it('opens the member profile’s presence link without workspace totals or exports', async () => {
  const member = '018f0000-0000-7000-8000-000000000010';
  const visits: URLSearchParams[] = [];
  let summaries = 0;
  server.use(
    http.get('/v1/presence', ({ request }) => {
      visits.push(new URL(request.url).searchParams);
      return HttpResponse.json(PRESENCE);
    }),
    http.get('/v1/presence/summary', () => {
      summaries++;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  const { user, router } = mountAt(
    `/activity?view=presence&member=${member}&connection=source-1&from=2026-09-01&to=2026-09-12`,
  );
  await waitFor(() => expect(visits).toHaveLength(1));
  expect(Object.fromEntries(visits[0] ?? [])).toMatchObject({
    memberId: member,
    includeTeam: 'true',
    by: 'day',
    connectionId: 'source-1',
    from: '2026-09-01',
    to: '2026-09-12',
  });
  expect(await screen.findByRole('table', { name: 'Days this community saw them' })).toBeVisible();
  expect(summaries).toBe(0);
  expect(screen.queryByRole('link', { name: 'Export CSV' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Clear member' }));
  await screen.findByRole('table', { name: 'People seen' });
  expect(router.state.location.search).not.toHaveProperty('member');
  expect(router.state.location.search).toMatchObject({
    connection: 'source-1',
    from: '2026-09-01',
    to: '2026-09-12',
  });
});

it('keeps contributions, last visit and daily history readable in a narrow member view', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
  const { user } = mountAt('/activity?view=presence&member=018f0000-0000-7000-8000-000000000010');
  const table = within(await screen.findByRole('table', { name: 'Days this community saw them' }));
  const row = await table.findByRole('row', { name: /forum.example.com/ });
  expect(within(row).getAllByRole('cell')).toHaveLength(2);
  expect(row).toHaveTextContent('0 contributions');
  expect(row).toHaveTextContent('Last seen');
  await user.click(table.getByText('Daily history'));
  expect(table.getByText('2026-09-01')).toBeVisible();
});

it('shows visits apart from contributions, and exposes collection uncertainty', async () => {
  mountAt('/activity?view=presence');
  expect(await screen.findByText('Quiet member')).toBeVisible();
  expect(screen.getByRole('link', { name: 'forum.example.com needs attention' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Visited without contributing' })).toBeNull();
  // No collection has succeeded on this source, so its status cannot imply
  // a successful read. The linked attention state explains why in a tooltip.
  expect(screen.queryByText(/Collection enabled/)).toBeNull();
  expect(screen.queryByText(/Last received/)).toBeNull();
  expect(screen.queryByText(/Observed visits, separate from contributions/)).toBeNull();
  expect(screen.queryByText(/observed days are a lower bound/)).toBeNull();
  expect(screen.queryByText(/· snapshot/)).toBeNull();
});

it('keeps visits from different sources distinct when the sidebar narrows the table', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(470);
  mountAt('/activity?view=presence');
  const table = within(await screen.findByRole('table', { name: 'People seen' }));
  const row = await table.findByRole('row', { name: /Quiet member/ });
  expect(table.queryByRole('columnheader', { name: 'Source' })).toBeNull();
  expect(row).toHaveTextContent('forum.example.com');
  expect(within(row).getAllByRole('cell')).toHaveLength(3);
});

it('draws the window as a column a day, from the tool’s own counts', async () => {
  mountAt('/activity?view=presence');
  // `ui/Chart.tsx` fetches Vega only once it has rows, so this is about the
  // figure being on the screen with the window it covers named, rather than
  // about the marks Vega eventually draws.
  const chart = await screen.findByRole('region', { name: 'People present each day' });
  expect(screen.queryByText(/Observed visits,/)).toBeNull();
  expect(screen.getByText('Visited without contributing')).toBeVisible();
  await waitFor(() => expect(chart).toHaveAttribute('aria-busy', 'false'));
  // Two days with somebody on them, from a page holding one row.
  expect(chart).not.toHaveTextContent('No visits observed in this range');
  expect(within(chart).getByRole('group')).toHaveAccessibleName(/most was 2 on 1 Sep/);
});

it('is a view of Activity, reachable by its old address', async () => {
  const { router, user } = mountAt('/presence');
  await waitFor(() => expect(router.state.location.pathname).toBe('/activity'));
  expect(router.state.location.search).toMatchObject({ view: 'presence' });
  expect(await screen.findByRole('button', { name: 'Presence' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // …and back, which changes the URL rather than hiding a panel.
  await user.click(screen.getByRole('button', { name: 'All' }));
  await waitFor(() => expect(router.state.location.search).not.toMatchObject({ view: 'presence' }));
  expect(await screen.findByText(/Newest first/)).toBeVisible();
});

it('has no sidebar row of its own any more', async () => {
  mountAt('/activity');
  const nav = await screen.findByRole('navigation');
  expect(nav.textContent).toContain('Activity');
  expect(nav.textContent).not.toContain('Presence');
});

/*
 * A day nobody was seen on is absent from `perDay` rather than zero, because
 * an unobserved day is unknown (ADR 0030). That only draws as a gap on a scale
 * that knows where the days are: an ordinal scale has one band per value it
 * was handed, so a fortnight of silence would close up and the chart would
 * report a steady community through a window it has no reading for.
 */
it('draws the days where they fall, so a day with no reading is a gap', () => {
  expect(windowDays('2026-09-01', '2026-09-04')).toEqual([
    '2026-09-01',
    '2026-09-02',
    '2026-09-03',
    '2026-09-04',
  ]);
  render(
    <PresenceChart
      from="2026-09-01"
      to="2026-09-04"
      today="2026-10-17"
      perDay={PRESENCE.perDay}
      loading={false}
    />,
  );
  const figure = screen.getByRole('img');
  // A column for every calendar day, read or not…
  expect(figure.children).toHaveLength(4);
  // …and the two nobody reported are marked as no reading, not as zero.
  expect(figure.querySelectorAll('[title$="no reading"]')).toHaveLength(2);
  // The day is the UTC day the server sent, not an instant in the reader's
  // timezone, which for a UTC day is the previous one half the time.
  expect(figure.children[0]).toHaveAttribute('title', '1 Sep · 2 people');
  expect(figure.children[3]).toHaveAttribute('title', '4 Sep · 1 person');
});

/*
 * The other view's feed is a paged fetch of every event in the workspace. It
 * is one `enabled` flag away from running behind a panel nobody is looking at,
 * on every filter change, which is the kind of thing that is only ever noticed
 * in somebody's network tab.
 */
it('reads tab counts but no activity rows while the presence view is up', async () => {
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Quiet member');
  expect(
    recorded
      .filter((r) => r.path === '/v1/activity')
      .every((r) => r.search.get('include') === 'totals' && r.search.get('limit') === '1'),
  ).toBe(true);
  // …and asks the moment the other view is chosen, or the toggle is a way to
  // make the screen permanently empty.
  await user.click(screen.getByRole('button', { name: 'All' }));
  await waitFor(() =>
    expect(recorded.filter((r) => r.path === '/v1/activity').length).toBeGreaterThan(0),
  );
});

/*
 * No heading on Activity, where the toggle above says which view this is; one
 * on a member, where this block sits between `CrmFacts` and `Notes` and would
 * otherwise be a filter row and a table with nothing saying what they are of.
 */
it('names itself on a member page and not on Activity', async () => {
  mountAt('/activity?view=presence');
  await screen.findByText('Quiet member');
  expect(screen.queryByRole('heading', { name: 'Community presence' })).toBeNull();
  expect(await screen.findByRole('heading', { name: 'Activity' })).toBeVisible();
});

it.for(['desktop', 'phone'])(
  'links to this member’s visits on %s',
  async (device, { onTestFinished }) => {
    if (device === 'phone') {
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 767px)',
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }));
    }
    mountAt('/members/mem-1');
    const region = await screen.findByRole('region', { name: 'Community presence' });
    expect(within(region).getByRole('heading', { name: 'Presence' })).toBeVisible();
    expect(within(region).getByRole('link')).toHaveAttribute(
      'href',
      '/activity?view=presence&member=mem-1',
    );
  },
);

/*
 * The selected underline tab must not carry a second colour class.
 * Tailwind emits `.text-muted` after `.text-ink`, with equal specificity,
 * so carrying both would make the selected tab look unselected.
 */
it('underlines the selected view, with nothing competing for the colour', async () => {
  mountAt('/activity?view=presence');
  const chosen = await screen.findByRole('button', { name: 'Presence' });
  const other = screen.getByRole('button', { name: 'All' });
  expect(chosen).toHaveClass('bg-ink', 'text-ground', 'md:bg-transparent', 'md:text-ink');
  expect(chosen.className).toContain('border-ink');
  expect(chosen.className).toContain('text-ink');
  expect(chosen.className).not.toContain('text-muted');
  expect(other.className).toContain('text-muted');
  expect(other.className).toContain('border-transparent');
  // The tabs are a row of their own: no filter shares it.
  expect(chosen.closest('fieldset')?.textContent).toContain('AllBusiest threadsPresence');
});

/*
 * A first page can take a second on a workspace with a year of window.
 * The table needs a loading state: filters over blank space would read
 * as "no visits" rather than "not yet".
 */
it('rules the table lanes while the first page is still coming', async () => {
  let release = () => {};
  const arrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get('/v1/presence', async () => {
      await arrived;
      return HttpResponse.json(PRESENCE);
    }),
  );
  mountAt('/activity?view=presence');

  const table = await screen.findByRole('table');
  expect(table).toHaveAttribute('aria-busy', 'true');
  expect(table.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  // …and the blank-looking answer is not asserted while the question is open.
  expect(screen.queryByText(/No observed visits match these filters/)).toBeNull();

  release();
  expect(await screen.findByText('Quiet member')).toBeVisible();
  await waitFor(() => expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false'));
  expect(screen.getByRole('table').querySelectorAll('.animate-pulse')).toHaveLength(0);
});

/*
 * `perDay` is the whole window and only the first page carries it, so it is a
 * field this screen must be able to be handed an answer without. The rows are
 * the same rows either way; the figure above them simply has nothing to draw.
 */
it('reads the rows when the answer carries no per-day counts', async () => {
  const { perDay: _perDay, ...withoutPerDay } = PRESENCE;
  server.use(http.get('/v1/presence', () => HttpResponse.json(withoutPerDay)));
  mountAt('/activity?view=presence');
  expect(await screen.findByText('Quiet member')).toBeVisible();
  const chart = screen.getByRole('region', { name: 'People present each day' });
  await waitFor(() => expect(chart).toHaveAttribute('aria-busy', 'false'));
  expect(within(chart).getByText('No visits observed in this window')).toBeVisible();
  // …and the average that would have come from it is not shown as a number.
  expect(screen.getByText('On an average day').nextElementSibling).toHaveTextContent('—');
});

/*
 * The page header says how many people were here, and the three numbers under
 * the filters are worked out from the answer rather than drawn: a headcount
 * from the rows, the average over the days with a reading (an unobserved day
 * is unknown, not zero), and the share who contributed nothing.
 */
it('heads the view with how many people were here, from the answer', async () => {
  mountAt('/activity?view=presence');
  expect(await screen.findByTestId('page-summary')).toHaveTextContent(
    '1 person was here in the last 30 days',
  );
  const stat = (label: string) => screen.getByText(label).closest('div');
  expect(stat('People present (30d)')).toHaveTextContent('1');
  // (2 + 1) / 2 days with a reading.
  expect(stat('On an average day')).toHaveTextContent('2');
  expect(stat('Visited without contributing')).toHaveTextContent('1');
});

/*
 * The headcount is counted from the rows, so while there are pages left it is
 * a floor — and the share, which a partial list would skew towards whoever
 * was seen most recently, is not shown at all.
 */
it('says a headcount is a floor while pages remain', async () => {
  server.use(
    http.get('/v1/presence', () => HttpResponse.json({ ...PRESENCE, nextCursor: 'next' })),
  );
  mountAt('/activity?view=presence');
  expect(await screen.findByTestId('page-summary')).toHaveTextContent(
    '1+ people were here in the last 30 days',
  );
  expect(screen.getAllByText('Visited without contributing')).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Show more' })).toBeVisible();
});

/*
 * The API answers one row per person per day. The table is who was here, so a
 * person seen on three days is one row, carrying the window's totals and the
 * newest of those days as when they were last seen.
 */
it('folds a person’s days into one row', async () => {
  const visit = PRESENCE.days[0] as (typeof PRESENCE.days)[number];
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json({
        ...PRESENCE,
        days: [
          { ...visit, day: '2026-09-04', daysVisited: 2, contributions: 3 },
          { ...visit, day: '2026-09-01', daysVisited: 2, contributions: 3 },
        ],
      }),
    ),
  );
  mountAt('/activity?view=presence');
  expect(await screen.findByText('Quiet member')).toBeVisible();
  expect(screen.getAllByText('Quiet member')).toHaveLength(1);
  const row = screen.getByText('Quiet member').closest('tr') as HTMLElement;
  expect(within(row).getByRole('img', { name: 'forum.example.com' })).toBeVisible();
  expect(within(row).getByText('2')).toBeVisible();
  expect(within(row).getByText('3')).toBeVisible();
  expect(within(row).getByRole('link', { name: /Quiet member/ })).toHaveAttribute(
    'href',
    '/members/mem-1',
  );
});

/*
 * The custom range is sent only once applied, not while editing the date chip.
 */
it('asks for what the chips say', async () => {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get('/v1/presence', ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json(PRESENCE);
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Quiet member');
  const last = () => asked.at(-1);
  expect(last()?.get('by')).toBe('person');
  expect(last()?.get('includeTeam')).toBe('false');
  await user.click(screen.getByRole('button', { name: /Last 30 days/ }));
  const fromBox = screen.getByLabelText('Presence from');
  const toBox = screen.getByLabelText('Presence to');
  await user.clear(fromBox);
  await user.type(fromBox, '2026-09-01');
  await user.clear(toBox);
  await user.type(toBox, '2026-09-12');
  await user.click(screen.getByRole('button', { name: 'Apply' }));
  await waitFor(() => expect(last()?.get('from')).toBe('2026-09-01'));
  expect(last()?.get('to')).toBe('2026-09-12');
  expect(screen.getByRole('button', { name: /1 Sep – 12 Sep/ })).toBeVisible();
  expect(await screen.findByTestId('page-summary')).toHaveTextContent(
    'here between 1 Sep and 12 Sep',
  );
});

it('omits the retired minimum-days and quiet filters from workspace presence', async () => {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get('/v1/presence', ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json(PRESENCE);
    }),
  );
  mountAt('/activity?view=presence');
  await screen.findByText('Quiet member');
  expect(screen.queryByRole('button', { name: /Here .* days/ })).toBeNull();
  expect(screen.queryByRole('spinbutton', { name: 'Minimum days present' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Visited without contributing' })).toBeNull();
  expect(asked.at(-1)?.get('by')).toBe('person');
  expect(asked.at(-1)?.has('minDays')).toBe(false);
  expect(asked.at(-1)?.has('quiet')).toBe(false);
});

it('returns date-menu focus on Escape using the shared primitive', async () => {
  const { user } = mountAt('/activity?view=presence');
  const trigger = await screen.findByRole('button', { name: 'Last 30 days' });
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('menuitemradio', { name: 'Last 7 days' })).toHaveFocus();
  await user.tab();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(trigger).toHaveFocus();
});

it('keeps the date trigger mounted on selection and synchronizes custom date drafts', async () => {
  const { user } = mountAt('/activity?view=presence');
  const trigger = await screen.findByRole('button', { name: 'Last 30 days' });
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('menuitemradio', { name: 'Last 7 days' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('button', { name: 'Last 7 days' })).toBe(trigger);
  expect(trigger).toHaveFocus();
  await user.keyboard('{Enter}');
  const from = screen.getByLabelText('Presence from');
  const to = screen.getByLabelText('Presence to');
  const today = new Date().toISOString().slice(0, 10);
  expect(to).toHaveValue(today);
  expect(from).toHaveValue(new Date(Date.parse(today) - 6 * 86_400_000).toISOString().slice(0, 10));
  await user.clear(from);
  await user.type(from, '2026-09-01');
  await user.clear(to);
  await user.type(to, '2026-09-04');
  await user.click(screen.getByRole('button', { name: 'Apply' }));
  expect(screen.getByRole('button', { name: '1 Sep – 4 Sep' })).toBe(trigger);
  expect(trigger).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByLabelText('Presence from')).toHaveValue('2026-09-01');
  expect(screen.getByLabelText('Presence to')).toHaveValue('2026-09-04');
});

it('shows unavailable statistics and chart after a failed read, without empty or loading claims', async () => {
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json(
        { error: { code: 'INTERNAL', message: 'Presence read failed' } },
        { status: 500 },
      ),
    ),
  );
  mountAt('/activity?view=presence');
  expect(await screen.findByText('Presence is unavailable right now.')).toBeVisible();
  const chart = screen.getByRole('region', { name: 'People present each day' });
  expect(chart).toHaveAttribute('aria-busy', 'false');
  expect(chart).toHaveTextContent('Presence chart unavailable');
  expect(chart).not.toHaveTextContent('No visits observed in this range');
  const stat = screen.getByText('People present (30d)').closest('div') as HTMLElement;
  expect(stat).toHaveTextContent('Unavailable');
  expect(stat.querySelector('.animate-pulse')).toBeNull();
  expect(screen.queryByText('No visits match these filters.')).toBeNull();
  expect(screen.queryByText(/Presence is off/)).toBeNull();
});

it('tells a member with no recent visits from one no source reports on', async () => {
  server.use(http.get('/v1/presence', () => HttpResponse.json({ ...PRESENCE, days: [] })));
  const quiet = mountAt('/members/mem-1');
  expect(await screen.findByText('No visits recorded in the last 30 days')).toBeVisible();
  quiet.unmount();
  server.use(
    http.get('/v1/presence', () => HttpResponse.json({ ...PRESENCE, sources: [], days: [] })),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByText('No visit data')).toBeVisible();
});

it('discards a custom start date when the current preset is chosen again', async () => {
  const { user } = mountAt('/activity?view=presence');
  const trigger = await screen.findByRole('button', { name: 'Last 30 days' });
  await user.click(trigger);
  const from = screen.getByLabelText<HTMLInputElement>('Presence from');
  const start = from.value;
  await user.clear(from);
  await user.click(screen.getByRole('menuitemradio', { name: 'Last 30 days' }));
  await user.click(trigger);
  expect(screen.getByLabelText('Presence from')).toHaveValue(start);
});
