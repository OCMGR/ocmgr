import { screen, waitFor, within } from '@testing-library/react';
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
          { ...SOURCE_FIXTURES[6], health: { state: 'no_recent_data' } },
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
  expect(await screen.findByText('5 connected · 1 needs attention')).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: 'No recent data · 1' })).toBeInTheDocument();
  expect(screen.getByRole('rowheader', { name: 'Imported · 2' })).toBeInTheDocument();
  expect(screen.getByTestId('source-c-export')).toHaveTextContent('Last imported');
  expect(screen.getByTestId('source-c-generic')).toHaveTextContent('No recent data');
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
  expect(sentence).toHaveAccessibleDescription(/When someone in the community.*#support · Slack/);
  expect(sentence.querySelector('strong')).toHaveTextContent('someone in the community');
  expect(screen.getByText(/Last posted .*41 in 7 days/)).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Start from a template' })).toBeInTheDocument();
  const card = sentence.closest('.routing-phone-row') as HTMLElement;
  await user.click(within(card).getByRole('button', { name: 'Fix' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
});

const delivery = {
  ...attempt,
  id: 'receipt-phone',
  channel: 'destination',
  transportId: attempt.eventId,
  createdAt: at,
  updatedAt: at,
  attempts: 4,
};
function serveDeliveries(row = delivery) {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [destination] }),
    ),
    http.get('/v1/destinations/webhook-phone', () => HttpResponse.json(destination)),
    http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [row] })),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [attempt] })),
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
  );
}
it('opens the selected destination’s receipt from phone settings and lets the owner cancel a retry', async () => {
  serveDeliveries();
  const { user } = mountAt('/settings?section=destinations&destination=webhook-phone');
  const history = await screen.findByRole('link', { name: /View in Outbox/ });
  expect(history).toHaveAttribute('href', '/outbox?destination=webhook-phone');
  expect(screen.queryByRole('table', { name: 'Delivery attempts' })).toBeNull();
  await user.click(history);
  await user.click(await screen.findByRole('row', { name: /Member updated/ }));
  const sheet = await screen.findByRole('dialog', { name: 'Delivery receipt' });
  expect(within(sheet).getByRole('link', { name: 'Destination settings' })).toHaveAttribute(
    'href',
    '/destinations?destination=webhook-phone',
  );
  await user.click(within(sheet).getByText('Retry delivery'));
  const confirm = await screen.findByRole('dialog', { name: /Send Member updated to/ });
  await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
  expect(within(sheet).getByText('Retry delivery')).toBeVisible();
});

it('groups attempts under one phone receipt and confirms the exact delivery before retry', async () => {
  serveDeliveries();
  const retry = vi.fn(() => HttpResponse.json({ ok: true }));
  server.use(
    http.get('/v1/events/attempts', () =>
      HttpResponse.json({
        attempts: [attempt, { ...attempt, id: 'older', code: '503', reason: null }],
      }),
    ),
    http.post('/v1/events/event-phone/retry', retry),
  );
  const { user, router } = mountAt('/outbox?view=attempts&destination=webhook-phone');
  await user.click(await screen.findByRole('row', { name: /Member updated/ }));
  expect(router.state.location.search).toEqual({ destination: destination.id });
  const sheet = await screen.findByRole('dialog', { name: 'Delivery receipt' });
  await user.click(within(sheet).getByText('Delivery attempts'));
  expect(await within(sheet).findByText(attempt.reason)).toBeVisible();
  expect(within(sheet).getByText(/Failed 503/)).toBeVisible();
  expect(screen.queryByText('Retry all')).toBeNull();
  await user.click(within(sheet).getByText('Retry delivery'));
  expect(retry).not.toHaveBeenCalled();
  const confirm = await screen.findByRole('dialog', { name: /Send Member updated/ });
  expect(confirm).toHaveTextContent('process it twice');
  await user.click(within(confirm).getByText('Retry delivery'));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
});

it.each(['held', 'waiting', 'skipped', 'received'])(
  'does not retry a %s receipt even with a failed attempt',
  async (status) => {
    serveDeliveries({ ...delivery, status });
    const { user } = mountAt('/outbox');
    await user.click(await screen.findByRole('row', { name: /Member updated/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Delivery receipt' });
    await user.click(within(sheet).getByText(/Delivery attempts/));
    expect(await within(sheet).findByText(/Failed 410/)).toBeVisible();
    expect(within(sheet).queryByText('Retry delivery')).toBeNull();
  },
);

it('offers no retry to a member on the phone', async () => {
  setAuth({ role: 'member' });
  serveDeliveries();
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /ops.example.test/ }));
  expect(
    within(await screen.findByRole('dialog', { name: 'Delivery receipt' })).queryByText(
      'Retry delivery',
    ),
  ).toBeNull();
});

it.each([
  ['upsert', false],
  ['redact', true],
  ['dissolve', true],
] as const)('checks %s retry eligibility on a disabled phone sink', async (action, eligible) => {
  serveDeliveries();
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({
        sinks: [
          {
            id: 'sink-off',
            name: 'Disabled sink',
            mapping: 'hubspot',
            enabled: false,
            archivedAt: null,
          },
        ],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...delivery,
            channel: 'sink',
            destinationId: 'sink-off',
            topic: `sink.${action === 'dissolve' ? 'organisation' : 'member'}.${action}`,
            transportId: null,
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('row', { name: /Disabled sink/ }));
  const sheet = await screen.findByRole('dialog', { name: 'Delivery receipt' });
  expect(!!within(sheet).queryByText('Retry delivery')).toBe(eligible);
});
