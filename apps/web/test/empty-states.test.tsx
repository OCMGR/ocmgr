import { notifyManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { reset, STATS, server, setAuth, TAGS } from './server.js';

beforeEach(() => {
  reset();
});

function nothingSent() {
  server.use(
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [], nextCursor: null, remoteThrough: null }),
    ),
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
  );
}

it('explains Outbox, with steps and guides, before anything is connected', async () => {
  nothingSent();
  mountAt('/outbox');
  const empty = await screen.findByTestId('outbox-empty');
  expect(
    within(empty).getByRole('heading', { level: 2, name: 'A receipt for everything Datum sends' }),
  ).toBeVisible();
  expect(within(empty).getByRole('link', { name: 'Connect a destination' })).toHaveAttribute(
    'href',
    '/destinations?add=all',
  );
  expect(within(empty).getByRole('link', { name: 'Read the Outbox guide' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/events/outbox',
  );
  expect(screen.getByRole('heading', { level: 1, name: 'Outbox' })).toBeVisible();
  expect(within(empty).getByRole('heading', { level: 3, name: 'Get started' })).toBeVisible();
  expect(within(empty).queryByRole('img')).toBeNull();
  expect(within(empty).getAllByRole('listitem')).toHaveLength(3);
  expect(
    within(within(empty).getByRole('navigation', { name: 'Guides' })).getAllByRole('link'),
  ).toHaveLength(4);
});

it('scales the decorative picture with its frame and stops observing on unmount', async () => {
  const disconnect = vi.fn();
  let resize: ((width: number) => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: (entries: { contentRect: { width: number } }[]) => void) {}
      observe(node: Element) {
        if (node.getAttribute('aria-hidden') === 'true')
          resize = (width) => this.callback([{ contentRect: { width } }]);
      }
      disconnect = disconnect;
    },
  );
  try {
    nothingSent();
    const { unmount } = mountAt('/outbox');
    const empty = await screen.findByTestId('outbox-empty');
    const frame = within(empty).getByText('Priya Nair').closest('[aria-hidden="true"]');
    expect(frame).toHaveClass('hidden', 'lg:block');
    expect(frame?.querySelector('a, button, input, [tabindex]')).toBeNull();
    act(() => resize?.(280));
    expect(frame?.firstElementChild).toHaveStyle({ transform: 'scale(0.5)' });
    act(() => resize?.(700));
    expect(frame?.firstElementChild).toHaveStyle({ transform: 'scale(1)' });
    unmount();
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the one-line empty view once a destination exists', async () => {
  nothingSent();
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'd1', type: 'webhook', target: 'https://example.com/hook' }],
      }),
    ),
  );
  mountAt('/outbox');
  expect(await screen.findByText(/No deliveries in this view/)).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it('leaves the connect button out for someone who cannot add a destination', async () => {
  nothingSent();
  setAuth({ role: 'member' });
  mountAt('/outbox');
  const empty = await screen.findByTestId('outbox-empty');
  expect(within(empty).queryByRole('link', { name: 'Connect a destination' })).toBeNull();
  expect(within(empty).getByRole('link', { name: 'Read the Outbox guide' })).toBeVisible();
  expect(within(empty).getByRole('link', { name: 'View destinations →' })).toHaveAttribute(
    'href',
    '/destinations',
  );
});

it('explains Automations before any run is reported', async () => {
  setAuth({ workflows: true });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations');
  const empty = await screen.findByTestId('automations-empty');
  expect(
    within(empty).getByRole('heading', { name: 'See what happens after the trigger' }),
  ).toBeVisible();
  expect(within(empty).getByRole('link', { name: 'View agent subscriptions' })).toHaveAttribute(
    'href',
    '/destinations#agent-subscriptions',
  );
  expect(within(empty).getByRole('link', { name: 'Events for agents →' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/agents/mcp-events',
  );
  expect(within(empty).getByRole('link', { name: 'Set up workflow reporting →' })).toHaveAttribute(
    'href',
    'https://ocmgr.com/docs/agents/workflow-reporting',
  );
});

const watching = {
  id: 'sub_quiet',
  workspaceId: 'ws-1',
  principal: 'user:u-1',
  grantId: 'workspace-grant',
  clientId: 'oauth:https://claude.ai/mcp-client.json',
  mine: true,
  active: true,
  eventName: 'member.updated',
  triggerLabel: 'A member record changed.',
  arguments: { skip_self: true },
  purpose: null as string | null,
  expiresAt: '2099-01-01T00:00:00Z',
  createdAt: '2026-10-27T10:00:00Z',
  lastDeliveryAt: null,
  eventsLast7Days: 12,
  highVolume: false,
  recommended: true,
  reporting: false,
};
function watched(...subscriptions: (typeof watching)[]) {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions, failedDeliveries: [] }),
    ),
  );
}

it('names an agent subscription without reporting and opens its reporting panel', async () => {
  watched(
    watching,
    { ...watching, id: 'sub_reports', eventName: 'member.created', reporting: true },
    { ...watching, id: 'sub_expired', eventName: 'member.merged', active: false },
  );
  const { user } = mountAt('/automations');
  const link = await screen.findByRole('link', {
    name: 'Set up reporting for Claude · Member updated →',
  });
  expect(screen.getByText(/Reporting is off/)).toBeVisible();
  expect(screen.getAllByRole('link', { name: /Set up reporting for/ })).toHaveLength(1);
  expect(link).toHaveAttribute('href', '/destinations?subscription=sub_quiet#workflow-reporting');
  await user.click(link);
  expect(await screen.findByRole('button', { name: 'Enable reporting' })).toBeVisible();
});

it('names the API key of an agent without reporting', async () => {
  watched({ ...watching, principal: 'api:key-1', clientId: 'api:key-1' });
  mountAt('/automations');
  expect(
    await screen.findByRole('link', {
      name: 'Set up reporting for zapier push · Member updated →',
    }),
  ).toBeVisible();
});

it('lets the owner reach subscriptions beyond the first three by purpose', async () => {
  watched(
    ...['a', 'b', 'c', 'd', 'e'].map((id) => ({
      ...watching,
      id: `sub_${id}`,
      purpose: `Draft ${id}`,
    })),
  );
  const { user } = mountAt('/automations');
  const more = await screen.findByRole('button', { name: 'Show 2 more', expanded: false });
  expect(screen.getAllByRole('link', { name: /Set up reporting for/ })).toHaveLength(3);
  await user.click(more);
  expect(
    screen.getByRole('link', { name: 'Set up reporting for Claude · Draft e →' }),
  ).toHaveAttribute('href', '/destinations?subscription=sub_e#workflow-reporting');
});

it('hides the hint during a refresh and unless reporting is explicitly off', async () => {
  watched(watching);
  const { queryClient } = mountAt('/automations');
  await screen.findByText(/Reporting is off/);
  const reply = deferredResponse();
  server.use(
    http.get('/v1/events/subscriptions', async () => {
      await reply.promise;
      return HttpResponse.json({
        subscriptions: [
          { ...watching, reporting: true },
          { ...watching, id: 'legacy', reporting: undefined },
        ],
        failedDeliveries: [],
      });
    }),
  );
  const refresh = queryClient.invalidateQueries({ queryKey: ['event-subscriptions'] });
  await waitFor(() => expect(screen.queryByText(/Reporting is off/)).toBeNull());
  reply.resolve();
  await act(async () => {
    await refresh;
    await new Promise<void>((resolve) => notifyManager.schedule(resolve));
  });
  expect(screen.queryByText(/Reporting is off/)).toBeNull();
});

it('drops cached subscription advice when the refresh fails', async () => {
  watched(watching);
  const { queryClient } = mountAt('/automations');
  await screen.findByText(/Reporting is off/);
  server.use(http.get('/v1/events/subscriptions', failure));
  await act(() => queryClient.invalidateQueries({ queryKey: ['event-subscriptions'] }));
  await waitFor(() => expect(screen.queryByText(/Reporting is off/)).toBeNull());
  expect(screen.getByTestId('automations-empty')).toBeVisible();
});

it('keeps a literal null workflow filtered and suggests clearing filters instead of changing reporting', async () => {
  setAuth({ workflows: true, role: 'viewer' });
  const filters: (string | null)[] = [];
  server.use(
    http.get('/v1/automations', ({ request }) => {
      filters.push(new URL(request.url).searchParams.get('workflow'));
      return HttpResponse.json({ runs: [], nextCursor: null });
    }),
  );
  const { user } = mountAt('/automations?workflow=null');
  expect(await screen.findByText(/No matching runs.*clearing the filters/)).toBeVisible();
  expect(screen.queryByText(/Enable reporting/)).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveValue('null');
  expect(filters).toEqual(['null']);
  await user.click(screen.getByRole('link', { name: 'Clear filters' }));
  await waitFor(() => expect(filters.at(-1)).toBeNull());
  expect(screen.getByRole('combobox', { name: 'Workflow' })).toHaveValue('');
});

it('keeps the one-line view when a filter matches no run', async () => {
  setAuth({ workflows: true });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations?state=failed');
  expect(await screen.findByText(/No matching runs/)).toBeVisible();
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});

const failure = () =>
  HttpResponse.json({ error: { code: 'INTERNAL', message: 'List unavailable' } }, { status: 500 });

it.each([
  ['outbox', '/v1/events/outbox', /Couldn’t load deliveries/],
  ['automations', '/v1/automations', /Couldn’t load runs/],
  ['segments', '/v1/segments', /Segments can't be read/],
  ['tags', '/v1/tags', /List unavailable/],
  ['links', '/v1/tracked-links', /List unavailable/],
] as const)('keeps %s onboarding out of pending and failed requests', async (page, path, error) => {
  setAuth({ workflows: true });
  nothingSent();
  const started = deferredResponse();
  const reply = deferredResponse();
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({ ...STATS, trackedLinks: { enabled: true, hosts: [] } }),
    ),
    http.get(path, async () => {
      started.resolve();
      await reply.promise;
      return failure();
    }),
  );
  mountAt(`/${page}`);
  await started.promise;
  expect(screen.queryByTestId(`${page}-empty`)).toBeNull();
  reply.resolve();
  expect(await screen.findByText(error)).toBeVisible();
  expect(screen.queryByTestId(`${page}-empty`)).toBeNull();
  expect(screen.queryByText(/Every tag is archived/)).toBeNull();
});

it('does not redisplay cached empty segments during a refetch that fails', async () => {
  server.use(http.get('/v1/segments', () => HttpResponse.json({ segments: [], total: 0 })));
  const { queryClient } = mountAt('/segments');
  await screen.findByTestId('segments-empty');
  const reply = deferredResponse();
  server.use(
    http.get('/v1/segments', async () => {
      await reply.promise;
      return failure();
    }),
  );
  act(() => {
    void queryClient.invalidateQueries({ queryKey: ['segments', 'pages'] });
  });
  await waitFor(() => expect(screen.queryByTestId('segments-empty')).toBeNull());
  reply.resolve();
  expect(await screen.findByRole('alert')).toHaveTextContent(/Segments can't be read/);
  expect(screen.queryByTestId('segments-empty')).toBeNull();
});

it('keeps segment pagination available when the list reports more rows', async () => {
  server.use(
    http.get('/v1/segments', () =>
      HttpResponse.json({ segments: [], total: 1, nextCursor: 'next' }),
    ),
  );
  mountAt('/segments');
  expect(await screen.findByRole('button', { name: 'Load more' })).toBeVisible();
  expect(screen.queryByTestId('segments-empty')).toBeNull();
});

it('keeps the archive reachable when every tag is archived', async () => {
  TAGS.splice(0, TAGS.length, ...TAGS.filter((t) => t.deletedAt));
  const { user } = mountAt('/tags');
  expect(await screen.findByText(/Every tag is archived/)).toBeVisible();
  expect(screen.queryByTestId('tags-empty')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Archived' }));
  expect(await screen.findByText('early adopter')).toBeVisible();
});

it('keeps search and the empty Archived tab on Tags', async () => {
  TAGS.splice(0, TAGS.length, ...TAGS.filter((t) => !t.deletedAt));
  const { user } = mountAt('/tags');
  await screen.findByText('champion');
  const box = screen.getByRole('searchbox', { name: 'Search tags' });
  await user.type(box, 'missing');
  expect(await screen.findByText('No tag matches “missing”.')).toBeVisible();
  expect(box).toHaveFocus();
  await user.clear(box);
  await user.click(screen.getByRole('button', { name: 'Archived' }));
  expect(await screen.findByText('No archived tags.')).toBeVisible();
  expect(screen.queryByTestId('tags-empty')).toBeNull();
});

it('offers no tag or segment creation to a viewer without tags', async () => {
  setAuth({ role: 'viewer' });
  TAGS.length = 0;
  mountAt('/tags');
  const empty = await screen.findByTestId('tags-empty');
  expect(within(empty).queryByRole('button')).toBeNull();
  expect(within(empty).queryByRole('link', { name: 'Make it a segment' })).toBeNull();
  expect(within(empty).getByRole('link', { name: 'Read the Tags guide' })).toBeVisible();
});

it('keeps Agent actions reachable with no runs, including its own empty line', async () => {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/community-actions', () => HttpResponse.json({ actions: [], nextCursor: null })),
  );
  const { user } = mountAt('/automations');
  await screen.findByTestId('automations-empty');
  await user.click(screen.getByRole('button', { name: 'Agent actions' }));
  expect(await screen.findByText('No recorded actions in this view.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Agent actions' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});

it.each([
  ['run', 'Automation run'],
  ['item', 'Action details'],
])('keeps a linked %s open after an empty runs response', async (param, title) => {
  setAuth({ workflows: true });
  const id = '018f0000-0000-7000-8000-000000000101';
  server.use(
    http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })),
    http.get('/v1/workflow-runs/:id', () =>
      HttpResponse.json({ name: 'Greeting', state: 'completed', updates: [] }),
    ),
    http.get('/v1/community-actions/:id', () =>
      HttpResponse.json({
        kind: 'slack_workflow',
        state: 'failed',
        actor: 'Greeting',
        history: [],
      }),
    ),
  );
  mountAt(`/automations?${param}=${id}`);
  if (param === 'item') await screen.findByText(/No matching runs/);
  const detail = await screen.findByRole(param === 'run' ? 'article' : 'dialog', { name: title });
  expect(await within(detail).findByText(/Greeting/)).toBeVisible();
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});

it('keeps the Outbox filters when a destination filter matches nothing', async () => {
  nothingSent();
  mountAt('/outbox?destination=gone');
  await screen.findByText(/No deliveries in this view/);
  expect(screen.getByRole('button', { name: 'Clear destination filter' })).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it('keeps the way back from an empty second page of deliveries', async () => {
  nothingSent();
  server.use(
    http.get('/v1/events/outbox', ({ request }) =>
      HttpResponse.json({
        deliveries: [],
        nextCursor: new URL(request.url).searchParams.has('cursor') ? null : 'next',
        remoteThrough: null,
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: /Older deliveries/ }));
  await screen.findByText(/No deliveries in this view/);
  expect(screen.getByRole('button', { name: /Newer/ })).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it('keeps the time picker when a removed destination had a delivery last week', async () => {
  nothingSent();
  const createdAt = new Date(Date.now() - 10 * 86400000).toISOString();
  const checked = deferredResponse();
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      const since = new URL(request.url).searchParams.get('since') ?? '';
      if (since < createdAt) checked.resolve();
      return HttpResponse.json({
        deliveries:
          since < createdAt
            ? [
                {
                  id: 'past',
                  destinationId: 'gone',
                  createdAt,
                  updatedAt: createdAt,
                  status: 'received',
                  topic: 'member.created',
                  subject: 'Past member',
                },
              ]
            : [],
        nextCursor: null,
        remoteThrough: null,
      });
    }),
  );
  const { user, queryClient } = mountAt('/outbox');
  await screen.findByText(/No deliveries in this view/);
  await checked.promise;
  await waitFor(() => expect(queryClient.isFetching({ queryKey: ['outbox'] })).toBe(0));
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
  await user.selectOptions(screen.getByLabelText('Time range'), '14');
  expect(await screen.findByText('Past member')).toBeVisible();
});

it('does not treat an archived sink as an unused Outbox', async () => {
  nothingSent();
  server.use(
    http.get('/v1/sinks', ({ request }) =>
      HttpResponse.json({
        sinks: new URL(request.url).searchParams.has('include_archived')
          ? [
              {
                id: 'past',
                name: 'Archived contacts',
                mapping: 'hubspot',
                enabled: false,
                archivedAt: new Date().toISOString(),
              },
            ]
          : [],
      }),
    ),
  );
  mountAt('/outbox');
  await screen.findByRole('option', { name: /Archived contacts/ });
  expect(await screen.findByText(/No deliveries in this view/)).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it('waits for older receipts and preserves the picker if that check fails', async () => {
  nothingSent();
  const started = deferredResponse();
  const reply = deferredResponse();
  server.use(
    http.get('/v1/events/outbox', async ({ request }) => {
      if (!new URL(request.url).searchParams.has('until'))
        return HttpResponse.json({ deliveries: [], remoteThrough: null });
      started.resolve();
      await reply.promise;
      return failure();
    }),
  );
  const { queryClient } = mountAt('/outbox');
  await started.promise;
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
  reply.resolve();
  await waitFor(() => expect(queryClient.isFetching({ queryKey: ['outbox'] })).toBe(0));
  expect(screen.getByLabelText('Time range')).toBeVisible();
  expect(screen.queryByTestId('outbox-empty')).toBeNull();
});

it.each(['member', 'viewer'] as const)('keeps the normal Runs list for a %s', async (role) => {
  setAuth({ workflows: true, role });
  server.use(http.get('/v1/automations', () => HttpResponse.json({ runs: [], nextCursor: null })));
  mountAt('/automations');
  expect(await screen.findByText(/No matching runs/)).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Run status' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Agent actions' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(screen.getByRole('button', { name: 'Runs' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByTestId('automations-empty')).toBeNull();
});

it.each([
  ['tags', '/v1/tags', { tags: [], total: 0, limit: 200 }, 'Archived'],
  ['links', '/v1/tracked-links', { links: [], nextCursor: null }, 'Show archived'],
] as const)(
  'does not infer an empty or archived-only %s list from a failed archive check',
  async (page, path, empty, toggle) => {
    const started = deferredResponse();
    const reply = deferredResponse();
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({ ...STATS, trackedLinks: { enabled: true, hosts: [] } }),
      ),
      http.get(path, async ({ request }) => {
        if (!new URL(request.url).searchParams.has('include_archived'))
          return HttpResponse.json(empty);
        started.resolve();
        await reply.promise;
        return failure();
      }),
    );
    mountAt(`/${page}`);
    await started.promise;
    expect(screen.queryByTestId(`${page}-empty`)).toBeNull();
    expect(screen.queryByText(/Every (tag|link) is archived/)).toBeNull();
    reply.resolve();
    expect(await screen.findByText('List unavailable')).toBeVisible();
    expect(screen.getByRole('button', { name: toggle })).toBeVisible();
    expect(screen.queryByTestId(`${page}-empty`)).toBeNull();
    expect(screen.queryByText(/Every (tag|link) is archived/)).toBeNull();
  },
);

it.each([
  ['tags', '/v1/tags', { tags: [], total: 0, limit: 200 }, false],
  ['links', '/v1/tracked-links', { links: [], nextCursor: null }, false],
  ['tags', '/v1/tags', { tags: [], total: 0, limit: 200 }, true],
  ['links', '/v1/tracked-links', { links: [], nextCursor: null }, true],
] as const)(
  'keeps the %s first-run view and focus through a background refetch (cached $3)',
  async (page, path, body, cached) => {
    TAGS.length = 0;
    const stats = { ...STATS, trackedLinks: { enabled: true, hosts: [] } };
    server.use(
      http.get('/v1/stats', () => HttpResponse.json(stats)),
      http.get(path, () => HttpResponse.json(body)),
    );
    const { queryClient, router } = mountAt(cached ? '/tags?tab=archived' : `/${page}`);
    if (cached) {
      await screen.findByText('No archived tags.');

      for (const archived of [false, true]) {
        const key =
          page === 'tags' ? ['tags', 'every', '', archived] : ['tracked-links', '', archived];
        queryClient.setQueryDefaults(key, { staleTime: 30_000, gcTime: Infinity });
        queryClient.setQueryData(
          key,
          page === 'tags' ? [] : { pages: [body], pageParams: [undefined] },
        );
      }
      await act(async () => {
        await router.navigate({ to: page === 'tags' ? '/tags' : '/links', search: {} });
      });
    }
    const empty = await screen.findByTestId(`${page}-empty`);
    const button = within(empty).getAllByRole('button')[0];
    if (!button) throw new Error('no button in the first-run view');
    act(() => button.focus());
    const reply = deferredResponse();
    server.use(
      http.get(path, async () => {
        await reply.promise;
        return HttpResponse.json(body);
      }),
      http.get('/v1/stats', async () => {
        await reply.promise;
        return HttpResponse.json(stats);
      }),
    );
    try {
      await act(async () => {
        void queryClient.invalidateQueries();
        // Flush the observers' fetching updates while the requests are held.
        await new Promise<void>((resolve) => notifyManager.schedule(resolve));
      });
      expect(
        queryClient.isFetching({ queryKey: [page === 'tags' ? 'tags' : 'tracked-links'] }),
      ).toBeGreaterThanOrEqual(2);
      expect(screen.getByTestId(`${page}-empty`)).toBe(empty);
      expect(button).toHaveFocus();
    } finally {
      reply.resolve();
    }
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByTestId(`${page}-empty`)).toBe(empty);
    expect(button).toHaveFocus();
  },
);
