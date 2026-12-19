import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const at = new Date().toISOString();
const receipt = {
  id: 'r1',
  eventId: 'e1',
  channel: 'agent',
  topic: 'member.created',
  destinationId: 'ChatGPT',
  subject: 'Priya',
  status: 'received',
  createdAt: at,
  updatedAt: at,
  attempts: 1,
  code: '202',
};
const failed = {
  ...receipt,
  id: 'r2',
  channel: 'sink',
  destinationId: 'sink-1',
  topic: 'sink.member.upsert',
  status: 'failed',
  code: null,
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/events/outbox', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('cursor'))
        return HttpResponse.json({ deliveries: [{ ...receipt, subject: 'Pat' }] });
      return HttpResponse.json({
        deliveries: query.get('status') === 'attention' ? [failed] : [receipt, failed],
        nextCursor: 'older',
        remoteThrough: at,
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
it('starts compact, distinguishes a receipt from a chat update and pages by cursor', async () => {
  const { user } = mountAt('/outbox');
  expect(await screen.findByLabelText('Row spacing')).toHaveValue('Compact');
  await user.click(await screen.findByRole('button', { name: /New member/ }));
  expect(screen.getByText(/can’t see whether a task ran/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
  await user.click(screen.getByText(/Older deliveries/));
  expect(await screen.findByRole('button', { name: /Pat.*ChatGPT/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Needs attention' }));
  expect(await screen.findByRole('button', { name: /Contact updated/ })).toBeVisible();
  expect(screen.queryByRole('button', { name: /New member/ })).toBeNull();
});
it('requires explicit confirmation before retrying one sink delivery', async () => {
  const retry = vi.fn(() => HttpResponse.json({ queued: true }));
  server.use(http.post('/v1/sink-deliveries/r2/retry', retry));
  const { user } = mountAt('/outbox?view=attention');
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
  await user.click(screen.getByText('Retry delivery'));
  expect(retry).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('dialog')).getByText('Retry delivery'));
  await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
});
it.each([
  ['sink.member.upsert', false],
  ['sink.member.redact', true],
  ['sink.organisation.dissolve', true],
] as const)('checks the receipt retry for %s on an archived sink', async (topic, allowed) => {
  server.use(
    http.get('/v1/sinks', () =>
      HttpResponse.json({
        sinks: [
          {
            id: 'sink-1',
            mapping: 'hubspot',
            name: 'Archived contacts',
            enabled: false,
            archivedAt: at,
          },
        ],
      }),
    ),
    http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [{ ...failed, topic }] })),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: /Archived contacts/ }));
  expect(!!screen.queryByText('Retry delivery')).toBe(allowed);
});

it('omits receipt retry for disabled webhooks and shows the durable attempt status', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        destinations: [{ id: 'wh', target: 'https://hooks.test', type: 'webhook', disabledAt: at }],
      }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...failed,
            channel: 'destination',
            destinationId: 'wh',
            transportId: 'e1',
            topic: 'member.created',
          },
        ],
      }),
    ),
    http.get('/v1/events/attempts', () =>
      HttpResponse.json({
        attempts: [
          {
            id: 'held_pending',
            status: 'failed',
            deliveryStatus: 'pending',
            time: at,
            code: 'held_published',
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: /hooks.test/ }));
  expect(screen.queryByText('Retry delivery')).toBeNull();
  await user.click(screen.getByText('Technical details'));
  expect(await screen.findByText(/Pending held_published/)).toBeVisible();
});

it('uses phone rows and a sheet, with no retry for a member', async () => {
  setAuth({ role: 'member' });
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const { user } = mountAt('/outbox');
  await user.click(await screen.findByRole('button', { name: /Contact updated/ }));
  expect(screen.queryByLabelText('Row spacing')).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Delivery receipt' })).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('surfaces a workflow failure while preserving the successful receipt and withholding retry', async () => {
  setAuth({ workflows: true });
  server.use(
    http.get('/v1/attention/summary', () =>
      HttpResponse.json({ issues: 1, requests: 0, mine: 0, items: [], asOf: at }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({
        deliveries: [
          {
            ...receipt,
            workflow: 'failed',
            result: 'workflow_failed',
            attention_reasons: ['workflow'],
            issueId: 'case',
            issueKind: 'issue',
          },
        ],
        remoteThrough: at,
      }),
    ),
  );
  const { user } = mountAt('/outbox');
  const row = await screen.findByRole('button', { name: /New member/ });
  expect(within(row).getByText('Workflow failed')).toBeVisible();
  expect(within(row).queryByText('Received')).toBeNull();
  await user.click(row);
  expect(await screen.findByText('Received')).toBeVisible();
  expect(screen.getByText(/View workflow issue/)).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});
