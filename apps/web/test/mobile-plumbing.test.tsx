import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { ROUTING_RULES, reset, server, setAuth } from './server.js';
import { completedCsv, SOURCE_FIXTURES } from './source-fixtures.js';

const at = new Date().toISOString();
const destination = {
  id: 'webhook-phone',
  type: 'webhook',
  target: 'https://ops.example.test/datum',
  topics: ['member.updated'],
  disabledAt: null,
  createdAt: at,
  recentFailures: 2,
  lastAttemptStatus: 'failed',
  config: { url: 'https://ops.example.test/datum' },
};
const attempt = {
  id: 'attempt-phone',
  eventId: 'event-phone',
  destinationId: destination.id,
  topic: 'member.updated',
  status: 'failed',
  code: '410',
  time: at,
  attemptNumber: 4,
  manual: false,
  reason: 'The endpoint refused this address.',
};
beforeEach(() => {
  reset();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});
afterEach(() => vi.unstubAllGlobals());

it('groups sources by health and renders the same matching figure and repair link', async () => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            health: {
              state: 'attention',
              reason: 'email_scope_missing',
              fix: { action: 'grant_scope' },
            },
          },
          { ...SOURCE_FIXTURES[1], health: { state: 'no_recent_data' } },
          completedCsv,
          {
            ...SOURCE_FIXTURES[4],
            health: { state: 'healthy' },
            matching: { share: 0.75, verifiedEmailAccounts: 15 },
          },
        ],
      }),
    ),
  );
  const { user, router } = mountAt('/sources');
  expect(await screen.findByText('4 connected · 1 needs attention')).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: 'No recent data · 1' })).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: 'Imported · 1' })).toBeInTheDocument();
  expect(
    within(screen.getByTestId('source-c-csv')).getByTitle('Last imported 3d ago'),
  ).toHaveTextContent(/^Last imported 3d ago$/);
  expect(screen.getByRole('rowheader', { name: /Healthy · 1\s*Matching/ })).toBeInTheDocument();
  expect(within(screen.getByTestId('source-c-hubspot')).getAllByText('75%').length).toBeGreaterThan(
    0,
  );
  await user.click(within(screen.getByTestId('source-c1')).getByRole('button', { name: 'Fix' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/c1'));
});

it('shows source repair steps, three facts and a working settings action', async () => {
  const { user, router } = mountAt('/sources/c-discourse');
  // A definition list has no implicit region role; its accessible label identifies the strip.
  expect(await screen.findByLabelText('Source facts')).toHaveTextContent('Last good sync');
  const repair = (await screen.findByRole('heading', { name: 'Discourse needs a new token' }))
    .parentElement;
  expect(repair).not.toBeNull();
  const button = within(repair as HTMLElement).getByRole('button', { name: 'Replace token' });
  await user.click(button);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'settings' }));
});

it('browses catalogue categories and searches tools outside the suggested set', async () => {
  const { user } = mountAt('/sources/connect');
  const browse = await screen.findByRole('region', { name: 'Browse source categories' });
  await user.click(await within(browse).findByRole('button', { name: /Data and files/ }));
  expect(await screen.findByRole('heading', { name: 'Generic', level: 3 })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '‹ All categories' }));
  const search = screen.getByRole('searchbox', { name: 'Search connectors' });
  expect(search).toHaveAttribute('placeholder', 'Find a tool');
  await user.type(search, 'Generic');
  expect(screen.getByRole('heading', { name: 'Generic', level: 3 })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Slack', level: 3 })).toBeNull();
});

it('uses rule sentences with emphasis, live delivery counts and the existing fix dialog', async () => {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({
        rules: [
          {
            ...ROUTING_RULES[0],
            destination: { ...ROUTING_RULES[0]?.destination, kind: 'channel' },
            deliveryStats: {
              windowDays: 7,
              lastDeliveredAt: at,
              counts: { delivered: 41, skipped: 3, failed: 0, held: 0 },
              byReason: [{ status: 'skipped', reason: 'not_in_channel', count: 3 }],
              days: [],
            },
          },
        ],
        readiness: [],
        total: 1,
      }),
    ),
  );
  const { user } = mountAt('/settings?section=routing');
  const sentence = await screen.findByRole('button', { name: 'Edit New issues → #support' });
  expect(sentence).toHaveTextContent('When someone in the community');
  expect(sentence.querySelector('strong')).toHaveTextContent('someone in the community');
  expect(screen.getByText(/Last posted .*41 in 7 days/)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Start from a template' })).toBeInTheDocument();
  const card = sentence.closest('.routing-phone-row') as HTMLElement;
  await user.click(within(card).getByRole('button', { name: 'Fix' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
});

function serveDeliveries(extra: object[] = []) {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [destination] }),
    ),
    http.get('/v1/destinations/webhook-phone', () => HttpResponse.json(destination)),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [attempt, ...extra] })),
    http.get('/v1/events/attempts/:id', () => HttpResponse.json(attempt)),
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
  );
}
it('opens only the selected destination’s attempts from phone settings', async () => {
  serveDeliveries();
  const { user } = mountAt('/settings?section=destinations&destination=webhook-phone');
  const history = await screen.findByRole('link', { name: /View in Outbox/ });
  expect(screen.queryByRole('table', { name: 'Delivery attempts' })).toBeNull();
  await user.click(history);
  await user.click(await screen.findByRole('link', { name: /Attempt log/ }));
  await user.click(await screen.findByRole('button', { name: 'Inspect attempt event-phone' }));
  const sheet = await screen.findByRole('dialog');
  expect(within(sheet).getByRole('button', { name: 'Retry now' })).toBeVisible();
  expect(within(sheet).getByRole('link', { name: 'Destination settings →' })).toHaveAttribute(
    'href',
    '/settings?section=destinations&destination=webhook-phone',
  );
  await user.click(within(sheet).getByRole('button', { name: 'Retry now' }));
  const confirm = await screen.findByRole('dialog', { name: /Send member.updated to/ });
  await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
  expect(within(sheet).getByRole('button', { name: 'Retry now' })).toBeVisible();
});

it('opens the phone failure sheet with the recorded response, retry and edit actions', async () => {
  serveDeliveries();
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Inspect member.updated attempt' }));
  const sheet = await screen.findByRole('dialog', { name: 'Delivery attempt' });
  expect(within(sheet).getByRole('heading', { name: 'member.updated' })).toBeInTheDocument();
  expect(within(sheet).getByText(/To https:.*4 attempts/)).toBeInTheDocument();
  expect(within(sheet).getByText('The endpoint refused this address.')).toBeInTheDocument();
  expect(await within(sheet).findByRole('button', { name: 'Edit address' })).toBeInTheDocument();
  await user.click(within(sheet).getByRole('button', { name: /Retry now/ }));
  expect(await screen.findByRole('dialog', { name: /Send member.updated/ })).toBeInTheDocument();
});

it('deduplicates retry-all events and keeps retries behind the existing confirmation', async () => {
  serveDeliveries([{ ...attempt, id: 'attempt-older' }]);
  const retry = vi.fn(() => HttpResponse.json({ ok: true }));
  server.use(http.post('/v1/events/:id/retry', retry));
  const { user, queryClient } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Retry all' }));
  expect(retry).not.toHaveBeenCalled();
  const confirmation = screen.getByRole('dialog', { name: 'Retry 1 failed delivery?' });
  serveDeliveries([
    { ...attempt, id: 'new-failure', eventId: 'new-event', topic: 'member.created' },
  ]);
  await act(() => queryClient.invalidateQueries({ queryKey: ['delivery-attempts'] }));
  await screen.findByRole('button', { name: 'Inspect member.created attempt' });
  expect(confirmation).toHaveAccessibleName('Retry 1 failed delivery?');
  await user.click(within(confirmation).getByRole('button', { name: 'Retry all' }));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
});

it('leaves skipped and pending held events out of retry-all', async () => {
  serveDeliveries([
    // #545: held receipts keep status "failed" whatever their real outcome.
    {
      ...attempt,
      id: 'held_skipped',
      eventId: 'held-1',
      status: 'failed',
      deliveryStatus: 'skipped',
    },
    {
      ...attempt,
      id: 'held_pending',
      eventId: 'held-2',
      status: 'failed',
      deliveryStatus: 'pending',
    },
    {
      ...attempt,
      id: 'held_failed',
      eventId: 'held-3',
      status: 'failed',
      deliveryStatus: 'failed',
    },
  ]);
  const retry = vi.fn(() => HttpResponse.json({ ok: true }));
  server.use(http.post('/v1/events/:id/retry', retry));
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Retry all' }));
  const confirmation = screen.getByRole('dialog', { name: 'Retry 1 failed delivery?' });
  await user.click(within(confirmation).getByRole('button', { name: 'Retry all' }));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  expect(retry).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ id: attempt.eventId }) }),
  );
});

it('restricts a combined retry to the 100 rows actually shown', async () => {
  serveDeliveries(
    Array.from({ length: 99 }, (_, i) => ({ ...attempt, id: `a-${i}`, eventId: `event-${i}` })),
  );
  server.use(
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [{ id: 'sink-1', name: 'Contacts' }] })),
    http.get('/v1/sink-deliveries', () =>
      HttpResponse.json({
        deliveries: [
          {
            id: 'old',
            sinkId: 'sink-1',
            action: 'upsert',
            memberId: 'member-1',
            status: 'failed',
            updatedAt: '2020-01-01T00:00:00Z',
          },
        ],
        total: 1,
      }),
    ),
  );
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Retry shown' }));
  expect(await screen.findByRole('dialog', { name: 'Retry 100 failed deliveries?' })).toBeVisible();
});

it('reports pending and skipped attempts accurately and leaves them out of individual retries', async () => {
  serveDeliveries([
    {
      ...attempt,
      id: 'held_published',
      eventId: 'published',
      topic: 'member.created',
      deliveryStatus: 'pending',
      code: 'held_published',
    },
    {
      ...attempt,
      id: 'rd_skipped',
      eventId: 'skipped',
      topic: 'member.tagged',
      deliveryStatus: 'skipped',
    },
  ]);
  const { user } = mountAt('/outbox?view=attempts');
  await screen.findByRole('button', { name: 'Inspect member.updated attempt' });
  expect(screen.queryByRole('button', { name: 'Inspect member.created attempt' })).toBeNull();
  expect(screen.getByText('1 failed in 7 days')).toBeVisible();
  await user.click(screen.getByText('All'));
  await screen.findByRole('button', { name: 'Inspect member.created attempt' });
  expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Inspect member.created attempt' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('Pending')).toBeVisible();
  expect(within(dialog).queryByText('This attempt failed')).toBeNull();
});

it('does not offer retries or editing to a non-owner', async () => {
  setAuth({ role: 'member' });
  serveDeliveries();
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Inspect member.updated attempt' }));
  const sheet = await screen.findByRole('dialog', { name: 'Delivery attempt' });
  expect(within(sheet).queryByRole('button', { name: /Retry|Edit address/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry all' })).toBeNull();
});

it('leaves disabled destinations and switched-off sink writes out of retries, but not erasures', async () => {
  const off = { ...destination, id: 'webhook-off', disabledAt: at };
  serveDeliveries([{ ...attempt, id: 'off-attempt', eventId: 'off-event', destinationId: off.id }]);
  const failure = { status: 'failed', attempts: 6, updatedAt: at, lastError: 'HTTP 500' };
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [destination, off] }),
    ),
    http.get('/v1/sinks', () =>
      HttpResponse.json({
        sinks: [
          { id: 'sink-off', name: 'Contacts', enabled: false, archivedAt: null },
          { id: 'sink-gone', name: 'Warehouse', enabled: false, archivedAt: at },
        ],
      }),
    ),
    http.get('/v1/sink-deliveries', () =>
      HttpResponse.json({
        deliveries: [
          { ...failure, id: 'write', sinkId: 'sink-off', action: 'upsert', memberId: 'm-1' },
          { ...failure, id: 'erase', sinkId: 'sink-gone', action: 'redact', memberId: 'm-2' },
        ],
        total: 2,
      }),
    ),
  );
  const retry = vi.fn(() => HttpResponse.json({ ok: true }));
  const sinkRetry = vi.fn(() => HttpResponse.json({ id: 'erase', status: 'pending' }));
  server.use(
    http.post('/v1/events/:id/retry', retry),
    http.post('/v1/sink-deliveries/:id/retry', sinkRetry),
  );
  const { user } = mountAt('/outbox?view=attempts');
  await user.click(await screen.findByRole('button', { name: 'Retry all' }));
  const confirmation = screen.getByRole('dialog', { name: 'Retry 2 failed deliveries?' });
  await user.click(within(confirmation).getByRole('button', { name: 'Retry all' }));
  await waitFor(() => expect(sinkRetry).toHaveBeenCalledTimes(1));
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ id: attempt.eventId }) }),
  );
  expect(sinkRetry).toHaveBeenCalledWith(
    expect.objectContaining({ params: expect.objectContaining({ id: 'erase' }) }),
  );
});
