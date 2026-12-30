import { act, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, SINKS, server, setAuth } from './server.js';

const at = new Date().toISOString();
const stats = {
  windowDays: 7,
  lastDeliveredAt: at,
  counts: { delivered: 1186, failed: 3, skipped: 0, held: 0 },
  byReason: [],
  days: Array.from({ length: 7 }, (_, i) => ({
    date: `2026-10-${15 + i}`,
    delivered: i * 20,
    failed: i % 2,
  })),
};
const destination = {
  id: 'webhook-1',
  type: 'webhook',
  target: 'https://hooks.example.test/community',
  topics: ['member.created', 'member.updated', 'segment.member_entered'],
  disabledAt: null,
  createdAt: at,
  recentFailures: 3,
  lastAttemptStatus: 'failed',
  deliveryStats: stats,
};
const attempt = {
  id: 'attempt-1',
  eventId: 'event-1',
  destinationId: destination.id,
  topic: 'member.updated',
  status: 'failed',
  code: '503',
  time: at,
  attemptNumber: 3,
  manual: false,
};
function status(on = true, waiting = 33) {
  server.use(
    http.get('/v1/ops', () =>
      HttpResponse.json({
        events: {
          pending: 3,
          unpublished: waiting - 3,
          oldestWaitingSeconds: 780,
          oldestWaitingOccurredAt: '2026-10-01T12:00:00.000Z',
          oldestPendingSeconds: 20,
          delivery: { ok: true },
        },
      }),
    ),
    http.get('/v1/events', ({ request }) => {
      const query = new URL(request.url).searchParams;
      recorded.push({ method: 'GET', path: '/v1/events', search: query });
      return HttpResponse.json({
        eventsDeliverySince: on ? at : null,
        events:
          query.get('status') === 'pending'
            ? [
                {
                  id: 'waiting',
                  occurredAt: '2026-10-01T12:00:00.000Z',
                  topic: 'member.created',
                  payload: {},
                },
              ]
            : [],
      });
    }),
  );
}
beforeEach(() => {
  configure({ reactStrictMode: true });
  reset();
  status();
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: false, destinations: [destination] }),
    ),
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [attempt] })),
  );
});
afterEach(() => configure({ reactStrictMode: false }));

it('counts pending plus unpublished, uses oldest waiting and shows seven-day paired bars', async () => {
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('33')).toBeVisible();
  expect(screen.getByText('13m')).toBeVisible();
  expect(screen.getByText('1,186 delivered')).toBeVisible();
  expect(screen.getByRole('img', { name: /Delivered and failed/ })).toHaveAccessibleName(
    /2026-10-15: 0 delivered, 0 failed/,
  );
  expect(screen.getByRole('link', { name: /View delivery history in Outbox/ })).toBeVisible();
});
it('reads On when a hosted instance reports no delivery health', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: true, destinations: [destination] }),
    ),
    http.get('/v1/ops', () =>
      HttpResponse.json({
        events: {
          pending: 0,
          unpublished: 0,
          oldestWaitingSeconds: null,
          oldestWaitingOccurredAt: null,
          oldestPendingSeconds: null,
          delivery: null,
        },
      }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('On')).toBeVisible();
  expect(screen.queryByText('Off')).toBeNull();
});
it('leaves no empty row under the figures when delivery is on and nothing waits', async () => {
  status(true, 0);
  server.use(
    http.get('/v1/ops', () =>
      HttpResponse.json({
        events: {
          pending: 0,
          unpublished: 0,
          oldestWaitingSeconds: null,
          oldestWaitingOccurredAt: null,
          oldestPendingSeconds: null,
          delivery: { ok: true },
        },
      }),
    ),
  );
  mountAt('/settings?section=destinations');
  const figures = (await screen.findByText('Last delivered')).parentElement?.parentElement;
  expect(await screen.findByText('On')).toBeVisible();
  expect([...(figures?.parentElement?.children ?? [])].filter((row) => !row.textContent)).toEqual(
    [],
  );
});
it('starts delivery only after confirming and calls the start endpoint', async () => {
  status(false);
  let called = false;
  server.use(
    http.post('/v1/events/delivery/start', () => {
      called = true;
      return HttpResponse.json({ configured: true, ok: true, eventsDeliverySince: at });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Switch on delivery →' }));
  expect(called).toBe(false);
  await user.click(
    within(screen.getByRole('dialog', { name: 'Switch on delivery?' })).getByRole('button', {
      name: 'Switch on',
    }),
  );
  await waitFor(() => expect(called).toBe(true));
});
it('uses the same rolling seven days for the replay preview and every send', async () => {
  const bodies: { since: string; dry_run?: boolean }[] = [];
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { since: string; dry_run?: boolean };
      bodies.push(body);
      return HttpResponse.json({
        configured: true,
        throughPosition: 'reviewed',
        matchedTotal: 3,
        matched: 3,
        published: bodies.length === 3 ? 2 : 0,
        errors: [],
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await screen.findByRole('button', { name: 'Replay 3 events' });
  const before = Date.now();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Replay range' }), 'week');
  await waitFor(() => expect(bodies).toHaveLength(2));
  const cutoff = bodies[1]?.since ?? '';
  expect(Date.parse(cutoff)).toBeGreaterThanOrEqual(before - 7 * 86400000);
  expect(Date.parse(cutoff)).toBeLessThanOrEqual(Date.now() - 7 * 86400000);
  await user.click(await screen.findByRole('button', { name: 'Replay 3 events' }));
  await waitFor(() =>
    expect(bodies.filter((body) => !body.dry_run)).toEqual([
      { since: cutoff, through_position: 'reviewed', limit: 500 },
      { since: cutoff, through_position: 'reviewed', limit: 500 },
    ]),
  );
});

it('previews a custom replay at local midnight and keeps the selected calendar date in the result', async () => {
  const since: string[] = [];
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { since: string };
      since.push(body.since);
      return HttpResponse.json({ matchedTotal: 0, throughPosition: null });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Replay range' }), 'custom');
  const input = screen.getByLabelText('Replay from', { selector: 'input' });
  fireEvent.change(input, { target: { value: '10000-01-01' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose a date');
  fireEvent.change(input, { target: { value: '2026-07-08' } });
  expect(await screen.findByText('Nothing waiting since 2026-07-08.')).toBeVisible();
  expect(since.at(-1)).toBe(new Date(2026, 6, 8).toISOString());
});

it('previews replay, sends bounded batches and stops when no progress is possible', async () => {
  const bodies: Record<string, unknown>[] = [];
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      return HttpResponse.json({
        matched: 3,
        throughPosition: 'reviewed',
        matchedTotal: 3,
        unpublished: 3,
        touched: body.dry_run ? 0 : 3,
        dryRun: !!body.dry_run,
        published: !body.dry_run && bodies.length === 2 ? 2 : 0,
        alreadyPublished: 0,
        failed: body.dry_run ? 0 : 1,
        pendingRemaining: 3,
        ownedByJob: 0,
        paused: false,
        configured: true,
        errors: body.dry_run ? [] : [{ eventId: 'event-1', error: 'Service unavailable' }],
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  expect(await screen.findByText('3 events will be sent to 1 destination.')).toBeVisible();
  expect(bodies[0]).toEqual({ since: '2026-10-01T12:00:00.000Z', dry_run: true });
  await user.click(screen.getByRole('button', { name: 'Replay 3 events' }));
  expect(await screen.findByText('event-1 · Service unavailable')).toBeVisible();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled());
  expect(bodies.filter((b) => !b.dry_run)).toEqual([
    { since: '2026-10-01T12:00:00.000Z', through_position: 'reviewed', limit: 500 },
    { since: '2026-10-01T12:00:00.000Z', through_position: 'reviewed', limit: 500 },
  ]);
  expect(screen.getByText('Sent 2 of 3')).toBeVisible();
});
const receipt = {
  ...attempt,
  id: 'receipt-1',
  channel: 'destination',
  transportId: attempt.eventId,
  createdAt: at,
  updatedAt: at,
  attempts: 3,
};

it('scopes attempt reads to one receipt and retries only its webhook after confirmation', async () => {
  let body: unknown;
  let query: URLSearchParams | undefined;
  server.use(
    http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [receipt] })),
    http.post('/v1/events/event-1/retry', async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ success: true });
    }),
    http.get('/v1/events/attempts', ({ request }) => {
      query = new URL(request.url).searchParams;
      return HttpResponse.json({ attempts: [{ ...attempt, responseBody: 'sensitive response' }] });
    }),
  );
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('row', { name: /Member updated.*hooks.example.test/ }));
  expect(query).toBeUndefined();
  await user.click(screen.getByText(/Delivery attempts/));
  expect(await screen.findByText(/Failed 503/)).toBeVisible();
  expect(query?.get('destinationId')).toBe(destination.id);
  expect(query?.get('eventId')).toBe(attempt.eventId);
  expect(screen.queryByText(/sensitive response/)).toBeNull();
  await user.click(screen.getByText('Retry delivery'));
  const confirm = screen.getByRole('dialog', { name: /Send Member updated/ });
  expect(body).toBeUndefined();
  await user.click(within(confirm).getByText('Retry delivery'));
  await waitFor(() => expect(body).toEqual({ destinationId: destination.id }));
});

it('shows failed sinks alongside webhooks and retries only the selected sink', async () => {
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({ sinks: [{ ...SINKS[0], deliveryStats: stats }] }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          receipt,
          {
            ...receipt,
            id: 'sd-failed',
            channel: 'sink',
            topic: 'sink.member.upsert',
            destinationId: 'sink-1',
            transportId: null,
          },
        ],
      }),
    ),
    http.post('/v1/sink-deliveries/sd-failed/retry', async ({ request }) => {
      recorded.push({
        method: 'POST',
        path: '/v1/sink-deliveries/sd-failed/retry',
        search: new URLSearchParams(),
        body: await request.json(),
      });
      return HttpResponse.json({ queued: true });
    }),
  );
  const { user } = mountAt('/outbox');
  expect(await screen.findByRole('row', { name: /Member updated/ })).toBeVisible();
  await user.click(await screen.findByRole('row', { name: /Contact updated.*HubSpot/ }));
  await user.click(screen.getByText(/Delivery attempts/));
  expect(screen.getByText(/Only the latest result/)).toBeVisible();
  await user.click(screen.getByText('Retry delivery'));
  await user.click(within(screen.getByRole('dialog')).getByText('Retry delivery'));
  await waitFor(() =>
    expect(recorded.find((r) => r.path === '/v1/sink-deliveries/sd-failed/retry')?.body).toEqual(
      {},
    ),
  );
});
it('switches a destination off through its API and retains keyboard access to the card', async () => {
  let disabled = false;
  server.use(
    http.get('/v1/destinations/webhook-1', () => HttpResponse.json(destination)),
    http.post('/v1/destinations/webhook-1/disable', () => {
      disabled = true;
      return HttpResponse.json({ success: true });
    }),
  );
  const { user, router } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('switch', { name: 'Enabled hooks.example.test' }));
  await waitFor(() => expect(disabled).toBe(true));
  const link = screen.getByRole('link', { name: 'hooks.example.test' });
  act(() => link.focus());
  await user.keyboard('{Enter}');
  await waitFor(() => expect(router.state.location.search.destination).toBe('webhook-1'));
});
it('opens personal-data help on hover and focus, with no on-page explanation', async () => {
  const { user } = mountAt('/settings?section=destinations');
  const toggle = await screen.findByRole('switch', { name: 'Include personal data in events' });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(screen.queryByText(/Adds email addresses/)).toBeNull();
  await user.hover(toggle);
  expect(await screen.findByText(/Adds email addresses/)).toBeVisible();
  await user.keyboard('{Escape}');
  await user.unhover(toggle);
  const matches = toggle.matches.bind(toggle);
  vi.spyOn(toggle, 'matches').mockImplementation((s) => s === ':focus-visible' || matches(s));
  act(() => toggle.focus());
  expect(await screen.findByText(/Adds email addresses/)).toBeVisible();
});
it('shows read-only cards without reading ops for a member', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/ops', () => {
      throw new Error('Forbidden read');
    }),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByRole('switch', { name: 'Enabled hooks.example.test' })).toBeDisabled();
  expect(screen.queryByText('33')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
it('renders empty, loading and error states independently', async () => {
  server.use(
    http.get('/v1/destinations', async () => {
      await delay('infinite');
      return HttpResponse.json({});
    }),
  );
  const view = mountAt('/settings?section=destinations');
  expect(await screen.findByRole('status', { name: 'Loading destinations' })).toBeVisible();
  view.unmount();
  server.use(
    http.get('/v1/destinations', () => HttpResponse.json({ configured: false, destinations: [] })),
  );
  const empty = mountAt('/settings?section=destinations');
  expect(await screen.findByText('No destinations yet.')).toBeVisible();
  expect(screen.queryByText('No events recorded yet.')).toBeNull();
  empty.unmount();
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json(
        { error: { code: 'CONNECTOR', message: 'Delivery unavailable' } },
        { status: 503 },
      ),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('Delivery unavailable')).toBeVisible();
  expect(screen.getByRole('link', { name: /View delivery history in Outbox/ })).toBeVisible();
});

it('previews all waiting using occurrence time, including failed-only publications', async () => {
  let resolve!: () => void;
  const waiting = new Promise<void>((r) => {
    resolve = r;
  });
  const bodies: unknown[] = [];
  let statusReads = 0;
  server.use(
    http.get('/v1/ops', async () => {
      if (++statusReads > 1) await waiting;
      return HttpResponse.json({
        events: {
          pending: 2,
          unpublished: 0,
          failed: 2,
          oldestWaitingOccurredAt: '2001-01-01T00:00:00.000Z',
          delivery: { ok: true },
        },
      });
    }),
    http.get('/v1/events', () => HttpResponse.json({ events: [], eventsDeliverySince: at })),
    http.post('/v1/events/publish', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ matchedTotal: 2, throughPosition: 'reviewed' });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  // Open while status is still loading: preview must wait for the authoritative cutoff.
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  expect(screen.getByRole('button', { name: 'Replay events' })).toBeDisabled();
  expect(bodies).toEqual([]);
  act(() => resolve());
  await waitFor(() =>
    expect(bodies).toEqual([{ since: '2001-01-01T00:00:00.000Z', dry_run: true }]),
  );
});

it('keeps skipped and held sink health visible with production stats', async () => {
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({
        sinks: [
          {
            ...SINKS[0],
            deliveryStats: {
              ...stats,
              counts: { delivered: 0, failed: 0, skipped: 4, held: 2 },
              byReason: [{ status: 'skipped', reason: 'Missing CRM property ocmgr_id', count: 4 }],
            },
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.hover(await screen.findByText('4 skipped'));
  expect(await screen.findByText(/Missing CRM property ocmgr_id/)).toBeVisible();
  expect(screen.getByText('2 held')).toBeVisible();
});

it('applies the seven-day cutoff and delivery problem filter on the server before paging', async () => {
  const start = Date.now();
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: 'Delivery problems' }));
  await waitFor(() => {
    const query = recorded.find(
      (r) => r.path === '/v1/events/outbox' && r.search.get('attention') === 'delivery',
    )?.search;
    const since = Date.parse(query?.get('since') ?? '');
    const week = 7 * 86400000;
    expect(since).toBeGreaterThanOrEqual(start - week);
    expect(since).toBeLessThanOrEqual(Date.now() - week);
    expect(query?.get('limit')).toBe('50');
  });
});

it('explains a paused replay with a link to the subscription and no CLI hint', async () => {
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      return HttpResponse.json({
        configured: true,
        paused: !body.dry_run,
        hint: 'Run ocmgr events publish',
        throughPosition: 'reviewed',
        matchedTotal: 3,
        matched: 3,
        published: 0,
        errors: [],
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await user.click(await screen.findByRole('button', { name: 'Replay 3 events' }));
  expect(await screen.findByRole('link', { name: 'See subscription' })).toHaveAttribute(
    'href',
    '/settings?section=usage',
  );
  expect(screen.queryByText(/ocmgr events publish/)).toBeNull();
  await user.hover(screen.getByText('Delivery is paused'));
  expect(await screen.findByText(/when the subscription is renewed/)).toBeVisible();
});

it('continues the reviewed replay after a lost batch even when all waiting moves', async () => {
  const writes: unknown[] = [];
  const held = deferredResponse();
  const since = '2026-10-01T12:00:00.000Z';
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run)
        return HttpResponse.json({
          matchedTotal: writes.length ? 18 : 3,
          throughPosition: writes.length ? 'later' : 'original',
        });
      writes.push(body);
      if (writes.length === 2) return HttpResponse.error();
      if (writes.length === 3) await held.promise;
      // New commits always leave more waiting. Guard the fixture against runaway loops.
      if (writes.length > 3) return HttpResponse.error();
      return HttpResponse.json({
        configured: true,
        matched: 2,
        published: writes.length === 1 ? 1 : 2,
        matchedTotal: writes.length === 1 ? 2 : 0,
        pendingRemaining: 50,
        errors: [],
      });
    }),
  );
  const { user, queryClient } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await user.click(await screen.findByRole('button', { name: 'Replay 3 events' }));
  await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByText('Sent 1 of 3')).toBeVisible();
  act(() => {
    queryClient.setQueriesData(
      { queryKey: ['events', 'replay-preview'] },
      { matchedTotal: 99, throughPosition: 'different' },
    );
    queryClient.setQueryData(['ops', 'replay-cutoff'], {
      events: { oldestWaitingOccurredAt: '2026-12-01T00:00:00Z' },
    });
  });
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(screen.getByText('Sent 1 of 3')).toBeVisible();
  held.resolve();
  await screen.findByText('Sent 3 of 3');
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Replay range' })).toBeEnabled());
  expect(writes).toEqual(Array(3).fill({ since, through_position: 'original', limit: 500 }));
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('drops replay progress and reviews a new range after failure', async () => {
  const held = deferredResponse();
  const writes: unknown[] = [];
  let reviews = 0;
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) {
        if (++reviews === 2) await held.promise;
        return HttpResponse.json({ matchedTotal: reviews + 1, throughPosition: String(reviews) });
      }
      writes.push(body);
      if (writes.length === 1) return HttpResponse.error();
      return HttpResponse.json({
        configured: true,
        matched: 3,
        published: 3,
        matchedTotal: 0,
        pendingRemaining: 20,
        errors: [],
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await user.click(await screen.findByRole('button', { name: 'Replay 2 events' }));
  await screen.findByRole('button', { name: 'Try again' });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Replay range' }), 'custom');
  fireEvent.change(screen.getByLabelText('Replay from', { selector: 'input' }), {
    target: { value: '2026-02-03' },
  });
  expect(screen.queryByText(/Sent 0 of/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Replay events' })).toBeDisabled();
  held.resolve();
  await user.click(await screen.findByRole('button', { name: 'Replay 3 events' }));
  await screen.findByText('Sent 3 of 3');
  expect(writes[1]).toEqual({
    since: new Date(2026, 1, 3).toISOString(),
    through_position: '2',
    limit: 500,
  });
});

it('recounts replay after a conflict and sends the new position only after review', async () => {
  const held = deferredResponse();
  const writes: unknown[] = [];
  let reviews = 0;
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (body.dry_run) {
        if (++reviews === 2) await held.promise;
        return HttpResponse.json({ matchedTotal: reviews + 1, throughPosition: String(reviews) });
      }
      writes.push(body);
      if (writes.length === 1)
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Preview again.' } },
          { status: 409 },
        );
      return HttpResponse.json({
        configured: true,
        matched: 3,
        published: 3,
        matchedTotal: 0,
        pendingRemaining: 20,
        errors: [],
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await user.click(await screen.findByRole('button', { name: 'Replay 2 events' }));
  await screen.findByText(/waiting events changed/i);
  expect(screen.getByRole('button', { name: 'Replay events' })).toBeDisabled();
  held.resolve();
  await user.click(await screen.findByRole('button', { name: 'Replay 3 events' }));
  await screen.findByText('Sent 3 of 3');
  expect(writes).toEqual(
    ['1', '2'].map((through_position) => ({
      through_position,
      since: '2026-10-01T12:00:00.000Z',
      limit: 500,
    })),
  );
});

it('disables replay when the preview has no log position', async () => {
  server.use(
    http.post('/v1/events/publish', () =>
      HttpResponse.json({ matchedTotal: 0, throughPosition: null }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  await screen.findByText(/Nothing waiting since/);
  expect(screen.getByRole('button', { name: 'Replay 0 events' })).toBeDisabled();
});

it.each(['preview', 'batch'])('shows the server’s reason for a refused replay %s', async (step) => {
  server.use(
    http.post('/v1/events/publish', async ({ request }) => {
      const body = (await request.json()) as { dry_run?: boolean };
      if (step === 'batch' && body.dry_run)
        return HttpResponse.json({ matchedTotal: 3, throughPosition: 'reviewed' });
      return HttpResponse.json(
        { error: { code: 'FORBIDDEN', message: 'Ask an admin for replay access.' } },
        { status: 403 },
      );
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Replay waiting events' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Replay waiting events' }));
  if (step === 'batch')
    await user.click(await dialog.findByRole('button', { name: 'Replay 3 events' }));
  const error = await dialog.findByText(/Ask an admin for replay access/);
  expect(error).toBeVisible();
  if (step === 'batch') expect(error).toHaveTextContent('Try again to continue this replay.');
  expect(dialog.getByRole('button', { name: 'Try again' })).toBeEnabled();
});
