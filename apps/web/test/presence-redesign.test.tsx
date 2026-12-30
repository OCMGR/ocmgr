import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { decodeFilter } from '../src/lib/filter-url.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';

function keyboardFocus(node: HTMLElement) {
  const matches = node.matches.bind(node);
  vi.spyOn(node, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => node.focus());
}
const today = new Date().toISOString().slice(0, 10);
const source = {
  connectionId: 's1',
  enabled: true,
  mode: 'push',
  host: 'forum.example.com',
  lastSuccessAt: new Date().toISOString(),
  lastError: null,
};
const filter = {
  all: [
    { field: 'contact.visited_days_30d', op: 'gte', value: 10 },
    { field: 'contact.is_team', op: 'is', value: false },
  ],
};
const cohort = {
  count: 8,
  filter,
  sample: [{ memberId: 'mem-1', name: 'Regular Ada', visitedDays30d: 22, lastVisited: today }],
};
const summary = {
  from: today,
  to: today,
  people: 66,
  averageDay: 31,
  stickiness: 0.47,
  stickinessPrevious: 0.43,
  visitedWithoutContributing: 58,
  teamExcluded: 12,
  sources: [source],
  cohorts: {
    regulars: cohort,
    lurkers: {
      ...cohort,
      count: 0,
      sample: [],
      filter: {
        all: [{ field: 'activity.count', op: 'eq', value: 0, where: { within_last_days: 90 } }],
      },
    },
    notObservedLately: { ...cohort, count: 0, sample: [] },
  },
};
const page = {
  from: today,
  to: today,
  sources: [source],
  perDay: [{ day: today, members: 31 }],
  days: [],
  people: [
    {
      memberId: 'mem-2',
      connectionId: 's1',
      name: 'Quiet Grace',
      daysVisited: 9,
      contributions: 0,
      lastDay: today,
      days: [today],
    },
  ],
};
let reads: URL[] = [];
beforeEach(() => {
  reset();
  reads = [];
  server.use(
    http.get('/v1/presence', ({ request }) => {
      const url = new URL(request.url);
      reads.push(url);
      return HttpResponse.json(
        url.searchParams.get('by') === 'day'
          ? { ...page, people: [], days: [{ ...page.people[0], day: today, bases: ['event'] }] }
          : page,
      );
    }),
    http.get('/v1/presence/summary', ({ request }) => {
      reads.push(new URL(request.url));
      return HttpResponse.json(summary);
    }),
  );
});
it('reads exact B16 counts, stickiness and trend, and complete person strips', async () => {
  mountAt('/activity?view=presence');
  expect(await screen.findByText('47%')).toBeVisible();
  expect(screen.getByText('▲ 4 pts')).toHaveClass('text-healthy');
  expect(screen.getByText('Excludes 12 team')).toBeVisible();
  expect(screen.getByText('58')).toBeVisible();
  expect(
    reads
      .filter((r) => r.pathname === '/v1/presence')
      .every((r) => r.searchParams.get('by') === 'person'),
  ).toBe(true);
  expect(reads.every((r) => r.searchParams.get('includeTeam') === 'false')).toBe(true);
  const row = (await screen.findByText('Quiet Grace')).closest('tr') as HTMLElement;
  const strip = within(row).getByRole('img', { name: /Observed days/ });
  expect(strip.children).toHaveLength(30);
  expect(strip.querySelectorAll('.bg-accent')).toHaveLength(1);
  expect(screen.queryByText('Daily history')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Visited without contributing' })).toBeNull();
});
it.each([
  [0.875, 2.5 / 3, '88%', '▲ 4 pts'],
  [0.875, 1, '88%', '▼ 13 pts'],
  [1, 0.875, '100%', '▲ 13 pts'],
  [0.575, 0.45, '58%', '▲ 13 pts'],
  // 39 of 40 and 87 of 100 as the server divides them: 10.5 points, less noise.
  [0.9749999999999999, 0.8700000000000001, '98%', '▲ 11 pts'],
] as const)(
  'rounds stickiness %s and the change from %s only for display',
  async (stickiness, stickinessPrevious, value, trend) => {
    server.use(
      http.get('/v1/presence/summary', () =>
        HttpResponse.json({ ...summary, stickiness, stickinessPrevious }),
      ),
    );
    mountAt('/activity?view=presence');
    expect(await screen.findByText(value)).toBeVisible();
    expect(screen.getByText(trend)).toBeVisible();
  },
);
it('does not save or link to the previous cohort while new filters load', async () => {
  const everyone = deferredResponse();
  server.use(
    http.get('/v1/presence/summary', async ({ request }) => {
      if (new URL(request.url).searchParams.get('includeTeam') === 'true') await everyone.promise;
      return HttpResponse.json(summary);
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Regular Ada');
  const save = () =>
    within(screen.getByRole('region', { name: 'Regulars' })).getByRole('button', {
      name: 'Save as segment',
    });
  const more = () =>
    within(screen.getByRole('region', { name: 'Regulars' })).queryByRole('link', {
      name: '+ 7 more',
    });
  expect(save()).toBeEnabled();
  expect(more()).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(await screen.findByRole('menuitemradio', { name: /everyone/i }));
  try {
    await waitFor(() => expect(save()).toBeDisabled());
    expect(more()).toBeNull();
  } finally {
    everyone.resolve();
  }
  await waitFor(() => expect(save()).toBeEnabled());
  expect(more()).toBeVisible();
});
it('saves the returned cohort filter and links to its full list and saved segment', async () => {
  let body: unknown;
  server.use(
    http.post('/v1/segments', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ id: 'saved-1', definition: { filter } }, { status: 201 });
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Regular Ada');
  const region = screen.getByRole('region', { name: 'Regulars' });
  await user.click(within(region).getByRole('button', { name: 'Save as segment' }));
  expect(body).toEqual({
    name: 'Regulars',
    description: 'Saved from Presence',
    definition: { filter },
  });
  expect(await within(region).findByRole('link', { name: 'Saved · Open' })).toHaveAttribute(
    'href',
    '/segments?open=saved-1',
  );
  const link = within(region).getByRole('link', { name: '+ 7 more' });
  expect(
    decodeFilter(
      new URL(link.getAttribute('href') ?? '', 'http://localhost').searchParams.get('filter') ??
        undefined,
    ),
  ).toEqual(filter);
});
it('never overwrites a same-named segment with a different definition', async () => {
  server.use(
    http.post('/v1/segments', () =>
      HttpResponse.json({ id: 'existing', definition: { filter: { all: [] } } }, { status: 201 }),
    ),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Regular Ada');
  const region = screen.getByRole('region', { name: 'Regulars' });
  await user.click(within(region).getByRole('button', { name: 'Save as segment' }));
  expect(
    await within(region).findByRole('link', { name: 'A segment with this name exists · Open' }),
  ).toHaveAttribute('href', '/segments?open=existing');
});
it('shows save errors and retry, or disables with a focusable write-access reason', async () => {
  server.use(
    http.post('/v1/segments', () =>
      HttpResponse.json(
        { error: { code: 'DATABASE', message: 'Save unavailable' } },
        { status: 503 },
      ),
    ),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Regular Ada');
  const region = screen.getByRole('region', { name: 'Regulars' });
  await user.click(within(region).getByRole('button', { name: 'Save as segment' }));
  expect(await within(region).findByRole('alert')).toHaveTextContent('Save unavailable');
  server.use(
    http.post('/v1/segments', () =>
      HttpResponse.json({ error: { code: 'FORBIDDEN', message: 'Denied' } }, { status: 403 }),
    ),
  );
  await user.click(within(region).getByRole('button', { name: 'Try again' }));
  await waitFor(() =>
    expect(within(region).getByRole('button', { name: 'Save as segment' })).toBeDisabled(),
  );
  keyboardFocus(
    within(region)
      .getByRole('button', { name: 'Save as segment' })
      .closest('[aria-disabled]') as HTMLElement,
  );
  expect(await screen.findByText('Needs write access')).toBeVisible();
});
it('updates scope, source, range, sort and the presence export together', async () => {
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Quiet Grace');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  await waitFor(() => expect(reads.at(-1)?.searchParams.get('includeTeam')).toBe('true'));
  await user.click(screen.getByRole('button', { name: 'All sources' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'forum.example.com' }));
  await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Last 7 days' }));
  await user.click(screen.getByRole('button', { name: 'Sorted by last seen' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Most days' }));
  await waitFor(() =>
    expect(
      reads.some(
        (r) =>
          r.searchParams.get('sort') === 'days' &&
          r.searchParams.get('connectionId') === 's1' &&
          r.searchParams.get('includeTeam') === 'true',
      ),
    ).toBe(true),
  );
  const href = new URL(
    screen.getByRole('link', { name: 'Export CSV' }).getAttribute('href') ?? '',
    'http://localhost',
  );
  expect(href.pathname).toBe('/v1/presence/export');
  expect(href.searchParams.get('connectionId')).toBe('s1');
  expect(href.searchParams.get('includeTeam')).toBe('true');
  expect(screen.getByText('People present (7d)')).toBeVisible();
});
// QA 2026-12-13 #8: the range, source and scope were lost on reload.
it('keeps the range, source and scope in the URL, and reads them back on load', async () => {
  const { user, router } = mountAt('/activity?view=presence');
  await screen.findByText('Quiet Grace');
  await user.click(screen.getByRole('button', { name: 'Community' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
  await user.click(screen.getByRole('button', { name: 'All sources' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'forum.example.com' }));
  await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Last 7 days' }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      view: 'presence',
      team: true,
      connection: 's1',
      days: 7,
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Everyone' }));
  await user.click(screen.getByRole('menuitemradio', { name: 'Community' }));
  await waitFor(() => expect(router.state.location.search).not.toHaveProperty('team'));
});
it('ignores a linked range longer than the API accepts', async () => {
  mountAt('/activity?view=presence&from=2024-01-01&to=2026-01-01');
  await screen.findByText('Quiet Grace');
  expect(screen.getByRole('button', { name: 'Last 30 days' })).toBeVisible();
  expect(reads.find((r) => r.pathname === '/v1/presence')?.searchParams.get('to')).toBe(today);
});

it('opens on the range, source and scope a link names', async () => {
  mountAt('/activity?view=presence&team=true&connection=s1&from=2026-09-01&to=2026-09-12');
  await screen.findByText('Quiet Grace');
  await waitFor(() => {
    const read = reads.find((r) => r.pathname === '/v1/presence')?.searchParams;
    expect(read?.get('includeTeam')).toBe('true');
    expect(read?.get('connectionId')).toBe('s1');
    expect(read?.get('from')).toBe('2026-09-01');
    expect(read?.get('to')).toBe('2026-09-12');
  });
  expect(screen.getByRole('button', { name: 'Everyone' })).toBeVisible();
  expect(screen.getByRole('button', { name: '1 Sep – 12 Sep' })).toBeVisible();
});
it('opens a day with the keyboard, reads only that day, and restores focus on Escape', async () => {
  const { user } = mountAt('/activity?view=presence');
  const bar = await screen.findByRole('button', { name: /31 people/ });
  bar.focus();
  await user.keyboard('{Enter}');
  const see = screen.getByRole('button', { name: 'see who →' });
  expect(see).toHaveFocus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByRole('link', { name: 'Quiet Grace' })).toBeVisible();
  expect(
    reads.some(
      (r) =>
        r.searchParams.get('by') === 'day' &&
        r.searchParams.get('from') === today &&
        r.searchParams.get('to') === today,
    ),
  ).toBe(true);
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(see).toHaveFocus();
});
it('opens cohort and KPI explanations on hover and keyboard focus', async () => {
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('47%');
  await user.hover(screen.getByText('Regulars'));
  expect(await screen.findByText('Present on 10 or more of the last 30 days.')).toBeVisible();
  await user.unhover(screen.getByText('Regulars'));
  keyboardFocus(screen.getByText('Stickiness'));
  expect(await screen.findByText(/unrounded average daily visitor count/)).toBeVisible();
  expect(screen.getByRole('link', { name: /Learn more →/ })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/activity/presence',
  );
});
it('distinguishes disabled collection, an empty window, unavailable reads and loading', async () => {
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json({ ...page, sources: [], people: [], perDay: [] }),
    ),
    http.get('/v1/presence/summary', () => HttpResponse.json({ ...summary, people: 0 })),
  );
  const off = mountAt('/activity?view=presence');
  expect(await screen.findByText('Presence is off.')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Switch on in Sources' })).toHaveAttribute(
    'href',
    '/sources',
  );
  expect(screen.queryByText(/0 people were here/)).toBeNull();
  off.unmount();
  setAuth({ role: 'member' });
  const member = mountAt('/activity?view=presence');
  expect(
    await screen.findByText('Presence is off. A workspace owner can turn it on in Sources.'),
  ).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Switch on in Sources' })).toBeNull();
  member.unmount();
  setAuth({ role: 'owner' });
  server.use(
    http.get('/v1/presence', () => HttpResponse.json({ ...page, people: [], perDay: [] })),
  );
  const empty = mountAt('/activity?view=presence');
  expect(await screen.findByText('No visits match these filters.')).toBeVisible();
  empty.unmount();
  server.use(
    http.get('/v1/presence', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
    ),
  );
  const failure = mountAt('/activity?view=presence');
  expect(await screen.findByRole('alert')).toHaveTextContent('Presence is unavailable right now.');
  expect(screen.queryByText('Presence is off.')).toBeNull();
  failure.unmount();
  server.use(
    http.get('/v1/presence', () => new Promise<never>(() => {})),
    http.get('/v1/presence/summary', () => new Promise<never>(() => {})),
  );
  mountAt('/activity?view=presence');
  expect(await screen.findByRole('table')).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByText('No visits match these filters.')).toBeNull();
});
it('pages people with the same filters and complete strips', async () => {
  server.use(
    http.get('/v1/presence', ({ request }) => {
      const url = new URL(request.url);
      reads.push(url);
      return HttpResponse.json(
        url.searchParams.has('cursor')
          ? { ...page, people: [{ ...page.people[0], memberId: 'mem-3', name: 'Next visitor' }] }
          : { ...page, nextCursor: 'next-people' },
      );
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  await user.click(await screen.findByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('Next visitor')).toBeVisible();
  expect(
    reads.some(
      (url) =>
        url.searchParams.get('cursor') === 'next-people' && url.searchParams.get('by') === 'person',
    ),
  ).toBe(true);
  expect(screen.getAllByRole('img', { name: /Observed days/ })).toHaveLength(2);
});

it('keeps yesterday selected through ordinary keyboard navigation to its action', async () => {
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  server.use(
    http.get('/v1/presence', ({ request }) => {
      reads.push(new URL(request.url));
      return HttpResponse.json({
        ...page,
        perDay: [{ day: yesterday, members: 17 }, ...page.perDay],
      });
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  const bar = await screen.findByRole('button', { name: /17 people/ });
  bar.focus();
  await user.keyboard('{Enter}');
  // Activation takes focus to the action; otherwise Tab passes today's bar.
  if (document.activeElement !== screen.getByRole('button', { name: 'see who →' })) {
    await user.tab();
    await user.tab();
  }
  await user.keyboard('{Enter}');
  await screen.findByRole('dialog');
  await waitFor(() =>
    expect(
      reads.some(
        (r) => r.searchParams.get('by') === 'day' && r.searchParams.get('from') === yesterday,
      ),
    ).toBe(true),
  );
});
it.each([false, true])(
  'preserves Everyone=%s when opening the full cohort in Members',
  async (everyone) => {
    const allFilter = { all: [filter.all[0]] };
    server.use(
      http.get('/v1/presence/summary', () =>
        HttpResponse.json({
          ...summary,
          cohorts: {
            ...summary.cohorts,
            regulars: { ...cohort, filter: everyone ? allFilter : filter },
          },
        }),
      ),
    );
    const { user, router } = mountAt('/activity?view=presence');
    await screen.findByText('Regular Ada');
    if (everyone) {
      await user.click(screen.getByRole('button', { name: 'Community' }));
      await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    }
    const region = screen.getByRole('region', { name: 'Regulars' });
    await user.click(within(region).getByRole('link', { name: '+ 7 more' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/members'));
    expect(router.state.location.search.team).toBe(everyone ? true : undefined);
    await waitFor(() => {
      const table = recorded.find((r) => r.path === '/v1/members' && r.search.has('include'));
      expect(decodeFilter(table?.search.get('filter') ?? undefined)).toEqual(
        everyone ? allFilter : filter,
      );
    });
  },
);
it.each(['stale', 'nothing collected yet', 'paused'])(
  'exposes %s collection in coverage and a source action',
  async (status) => {
    const lastSuccessAt =
      status === 'stale' ? new Date(Date.now() - 14 * 86400000).toISOString() : null;
    // A paused source keeps its line and says so, even after an error.
    const sources = [
      status === 'paused'
        ? { ...source, enabled: false, lastSuccessAt, lastError: 'Some visited accounts…' }
        : { ...source, lastSuccessAt },
    ];
    server.use(http.get('/v1/presence/summary', () => HttpResponse.json({ ...summary, sources })));
    const { user } = mountAt('/activity?view=presence');
    await screen.findByText('47%');
    expect(screen.getByRole('link', { name: `forum.example.com · ${status}` })).toHaveAttribute(
      'href',
      '/sources/s1',
    );
    await user.hover(screen.getByText('People present (30d)'));
    const tip = await screen.findByRole('dialog', { name: 'People present (30d)' });
    expect(tip).toHaveTextContent(status);
    if (lastSuccessAt)
      expect(tip).toHaveTextContent(new Date(lastSuccessAt).toLocaleString('en-GB'));
    expect(within(tip).getByRole('link', { name: /Learn more/ })).toBeVisible();
  },
);
it.each([
  [1.5, 'current'],
  [3, 'stale'],
])(
  'gives a daily Circle source longer before calling it stale: %d days is %s',
  async (days, status) => {
    const lastSuccessAt = new Date(Date.now() - days * 86400000).toISOString();
    const sources = [{ ...source, mode: 'circle', lastSuccessAt }];
    server.use(http.get('/v1/presence/summary', () => HttpResponse.json({ ...summary, sources })));
    const { user } = mountAt('/activity?view=presence');
    await screen.findByText('47%');
    await user.hover(screen.getByText('People present (30d)'));
    expect(await screen.findByRole('dialog', { name: 'People present (30d)' })).toHaveTextContent(
      status,
    );
  },
);
it('offers another checked name after each conflicting cohort save', async () => {
  const names: string[] = [];
  const searched: string[] = [];
  server.use(
    http.get('/v1/segments', ({ request }) => {
      searched.push(new URL(request.url).searchParams.get('query') ?? '');
      return HttpResponse.json({ segments: [] });
    }),
    http.post('/v1/segments', async ({ request }) => {
      const body = (await request.json()) as { name: string };
      names.push(body.name);
      return HttpResponse.json(
        {
          id: `saved-${names.length}`,
          definition: { filter: names.length < 3 ? { all: [] } : filter },
        },
        { status: 201 },
      );
    }),
  );
  const { user } = mountAt('/activity?view=presence');
  await screen.findByText('Regular Ada');
  const region = screen.getByRole('region', { name: 'Regulars' });
  await user.click(within(region).getByRole('button', { name: 'Save as segment' }));
  await user.click(
    await within(region).findByRole('button', { name: 'Save as “Regulars (presence)”' }),
  );
  await user.click(
    await within(region).findByRole('button', { name: 'Save as “Regulars (presence 2)”' }),
  );
  expect(await within(region).findByRole('link', { name: 'Saved · Open' })).toHaveAttribute(
    'href',
    '/segments?open=saved-3',
  );
  expect(names).toEqual(['Regulars', 'Regulars (presence)', 'Regulars (presence 2)']);
  expect(searched).toEqual(expect.arrayContaining(names));
});
it('counts a quiet visitor once even when they contributed in another community', async () => {
  const person = page.people[0];
  server.use(
    http.get('/v1/presence/summary', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 }),
    ),
    http.get('/v1/presence', () =>
      HttpResponse.json({
        ...page,
        people: [
          person,
          { ...person, connectionId: 's2', contributions: 3 },
          { ...person, connectionId: 's3' },
        ],
      }),
    ),
  );
  mountAt('/activity?view=presence');
  await screen.findAllByText('Quiet Grace');
  const metric = screen.getByText('Visited without contributing').closest('div') as HTMLElement;
  await waitFor(() => expect(within(metric).getByText('1')).toBeVisible());
});

it('still opens the requested cohort from a saved Presence link with JSON in the URL', async () => {
  mountAt(`/members?filter=${encodeURIComponent(JSON.stringify(JSON.stringify(filter)))}`);
  await waitFor(() => {
    const table = recorded.find((r) => r.path === '/v1/members' && r.search.has('include'));
    expect(decodeFilter(table?.search.get('filter') ?? undefined)).toEqual(filter);
  });
});
