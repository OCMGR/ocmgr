import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';

const result = {
  status: 'preview',
  deliveryId: 'delivery-409',
  sinkId: 'sink-1',
  memberId: 'new-member',
  retiredMemberId: 'old-member',
  retiredContactId: '4207',
  mergedIntoMemberId: 'survivor',
  providerUpdatedAt: '2026-11-01T10:00:00.000Z',
  message: 'Review this retired contact.',
};
beforeEach(() => {
  reset();
  server.use(
    http.post('/v1/sink-deliveries/:id/resolve-hubspot-conflict', async ({ request, params }) => {
      expect(params.id).toBe('delivery-409');
      const body = (await request.json()) as { confirm?: boolean };
      recorded.push({ method: 'POST', path: '/recovery', search: new URLSearchParams(), body });
      return HttpResponse.json({ ...result, status: body.confirm ? 'cleared' : 'preview' });
    }),
  );
});
async function prepare() {
  const { user } = mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  await user.click(await screen.findByText('Resolve a retired HubSpot contact conflict'));
  await user.type(screen.getByLabelText('Skipped delivery ID'), 'delivery-409');
  await user.type(screen.getByLabelText('Retired Datum member ID'), 'old-member');
  await user.type(screen.getByLabelText('Retired HubSpot contact ID'), '4207');
  await user.click(screen.getByRole('button', { name: 'Preview recovery' }));
  await screen.findByText('Review this retired contact.');
  return user;
}

it('opens skipped deliveries with recovery IDs in Outbox', async () => {
  server.use(
    http.get('/v1/sink-deliveries', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('status') !== 'skipped' || query.get('limit') !== '20')
        return HttpResponse.json({ deliveries: [], total: 0 });
      return HttpResponse.json({
        deliveries: [
          {
            id: 'delivery-409',
            sinkId: 'sink-1',
            subjectKind: 'member',
            memberId: 'member-409',
            action: 'upsert',
            status: 'skipped',
            attempts: 1,
            lastError: '409 [CONFLICT]: record conflict',
            createdAt: '2026-11-01T10:00:00.000Z',
          },
        ],
        total: 3,
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  const link = await screen.findByRole('link', { name: /View in Outbox/ });
  expect(link).toHaveAttribute('href', '/outbox?destination=sink-1');
  expect(screen.queryByRole('region', { name: 'Skipped deliveries' })).toBeNull();
  await user.click(link);
  await user.click(await screen.findByRole('link', { name: /Skipped deliveries/ }));
  expect(
    recorded.some(
      (r) => r.path === '/v1/events/outbox' && r.search.get('destinationId') === 'sink-1',
    ),
  ).toBe(true);
  const list = await screen.findByRole('region', { name: 'Skipped deliveries' });
  expect(within(list).getByText('delivery-409')).toBeVisible();
  expect(within(list).getByText('member-409')).toBeVisible();
  expect(within(list).getByText('409 [CONFLICT]: record conflict')).toBeVisible();
  expect(within(list).getByText('1 of 3')).toBeVisible();
});

it('lets an owner close a held erasure, saying what closing does not do', async () => {
  const held = {
    id: 'delivery-held',
    sinkId: 'sink-1',
    eventId: 'event-1',
    subjectKind: 'member',
    memberId: 'member-held',
    action: 'redact',
    status: 'pending',
    attempts: 0,
    lastError: 'The vendor refused this erasure: credentials rejected or access denied.',
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
  };
  let closed = false;
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/sink-deliveries', ({ request }) => {
      const query = new URL(request.url).searchParams;
      if (query.get('held_erasures') === 'true' && !closed)
        return HttpResponse.json({ deliveries: [held], total: 1 });
      if (query.get('status') === 'skipped' && closed)
        return HttpResponse.json({
          deliveries: [
            {
              ...held,
              status: 'skipped',
              lastError: 'Closed by an owner without erasing. Remove it by hand.',
            },
          ],
          total: 1,
        });
      return HttpResponse.json({ deliveries: [], total: 0 });
    }),
    http.post('/v1/sink-deliveries/:id/close-erasure', async ({ request, params }) => {
      const body = (await request.json()) as { confirm?: boolean };
      bodies.push({ id: params.id, ...body });
      if (body.confirm) closed = true;
      return HttpResponse.json({
        status: body.confirm ? 'closed' : 'preview',
        delivery: held,
        warning: 'Closing does not erase anything. Remove it by hand.',
      });
    }),
  );
  const { user } = mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  const section = await screen.findByRole('region', { name: 'Held erasures' });
  await user.click(within(section).getByRole('button', { name: 'Close erasure…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Close this erasure?' });
  await within(dialog).findByText(/does not erase anything/);
  const confirm = within(dialog).getByRole('button', { name: 'Close without erasing' });
  expect(confirm).toBeDisabled();
  await user.type(
    within(dialog).getByLabelText('Request or ticket reference (no personal details)'),
    'TICKET-1',
  );
  await user.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(bodies).toEqual([
    { id: 'delivery-held', confirm: false, action: 'close' },
    { id: 'delivery-held', confirm: true, reason: 'TICKET-1', action: 'close' },
  ]);
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Held erasures' })).toBeNull());
  await user.click(screen.getByRole('link', { name: /View in Outbox/ }));
  await user.click(await screen.findByRole('link', { name: /Skipped deliveries/ }));
  const skipped = await screen.findByRole('region', { name: 'Skipped deliveries' });
  expect(within(skipped).getByText('Closed')).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Held erasures' })).toBeNull();
});

it('hides the close control from a non-owner', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/sink-deliveries', ({ request }) =>
      HttpResponse.json(
        new URL(request.url).searchParams.get('held_erasures') === 'true'
          ? {
              deliveries: [
                {
                  id: 'delivery-held',
                  sinkId: 'sink-1',
                  eventId: 'event-1',
                  subjectKind: 'member',
                  action: 'redact',
                  status: 'pending',
                  attempts: 0,
                  lastError: 'The vendor refused this erasure.',
                  createdAt: '2026-11-01T10:00:00.000Z',
                  updatedAt: '2026-11-01T10:00:00.000Z',
                },
              ],
              total: 1,
            }
          : { deliveries: [], total: 0 },
      ),
    ),
  );
  mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  const section = await screen.findByRole('region', { name: 'Held erasures' });
  expect(within(section).getByText('delivery-held')).toBeVisible();
  expect(within(section).queryByRole('button', { name: 'Close erasure…' })).toBeNull();
});

it('trims the pasted IDs before sending them', async () => {
  const { user } = mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  await user.click(await screen.findByText('Resolve a retired HubSpot contact conflict'));
  const preview = screen.getByRole('button', { name: 'Preview recovery' });
  await user.type(screen.getByLabelText('Skipped delivery ID'), '  ');
  expect(preview).toBeDisabled();
  await user.type(screen.getByLabelText('Skipped delivery ID'), ' delivery-409 ');
  await user.type(screen.getByLabelText('Retired Datum member ID'), ' old-member ');
  await user.type(screen.getByLabelText('Retired HubSpot contact ID'), ' 4207 ');
  await user.click(preview);
  await screen.findByText('Review this retired contact.');
  expect(recorded.find((row) => row.path === '/recovery')?.body).toMatchObject({
    retired_member_id: 'old-member',
    retired_contact_id: '4207',
  });
});

it('previews without clearing and requires separate confirmations for clear and current-member send', async () => {
  const user = await prepare();
  expect(recorded.find((row) => row.path === '/recovery')?.body).toMatchObject({
    dry_run: true,
    confirm: false,
    expected_sink_id: 'sink-1',
  });
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(recorded.filter((row) => row.path === '/recovery')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  await screen.findByRole('button', { name: 'Send current member' });
  expect(recorded.filter((row) => row.path === '/recovery')[1]?.body).toMatchObject({
    dry_run: false,
    confirm: true,
    expected_updated_at: result.providerUpdatedAt,
  });
  expect(recorded.some((row) => row.path.endsWith('/test'))).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Send current member' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Send current member' }),
  );
  await waitFor(() =>
    expect(recorded.some((row) => row.path === '/v1/sinks/sink-1/test')).toBe(true),
  );
  expect(recorded.find((row) => row.path === '/v1/sinks/sink-1/test')?.body).toEqual({
    member_id: 'new-member',
  });
});

it('closes the clear dialog on a refusal, so the reason is not left behind it', async () => {
  const user = await prepare();
  server.use(
    http.post('/v1/sink-deliveries/:id/resolve-hubspot-conflict', () =>
      HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'The contact changed.' } },
        { status: 409 },
      ),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  await screen.findByText('The contact changed.');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('closes the send dialog on a failed send, so the reason is not left behind it', async () => {
  const user = await prepare();
  server.use(
    http.post('/v1/sinks/:id/test', () =>
      HttpResponse.json({ error: { code: 'USAGE', message: 'HubSpot refused.' } }, { status: 400 }),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Send current member' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Send current member' }),
  );
  await screen.findByText(/Sending failed: HubSpot refused\./);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('invalidates a preview when one of its IDs changes', async () => {
  const user = await prepare();
  await user.type(screen.getByLabelText('Retired HubSpot contact ID'), '8');
  expect(screen.queryByRole('button', { name: 'Review email clear' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send current member' })).toBeNull();
});

it('does not expose recovery controls to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/settings?section=destinations&destination=sink%3Asink-1');
  await screen.findByRole('heading', { name: 'Champions → HubSpot' });
  expect(screen.queryByText('Resolve a retired HubSpot contact conflict')).toBeNull();
});

it('keeps a transient clear failure separate from sending the current member', async () => {
  const user = await prepare();
  server.use(
    http.post('/v1/sink-deliveries/:id/resolve-hubspot-conflict', () =>
      HttpResponse.json({
        ...result,
        status: 'retry',
        retryAfterSeconds: 60,
        message: 'Retry the confirmed recovery.',
      }),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  await screen.findByText('Retry after 60 seconds.');
  expect(screen.getByRole('button', { name: 'Retry email clear' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Send current member' })).toBeNull();
  expect(recorded.some((row) => row.path.endsWith('/test'))).toBe(false);
});

it('offers the retry once the delay has passed, and confirms the same request', async () => {
  const user = await prepare();
  let confirmed = 0;
  server.use(
    http.post('/v1/sink-deliveries/:id/resolve-hubspot-conflict', async ({ request }) => {
      const body = (await request.json()) as { confirm: boolean };
      if (body.confirm) confirmed += 1;
      return HttpResponse.json(
        confirmed === 1
          ? { ...result, status: 'retry', retryAfterSeconds: 0, message: 'Retry.' }
          : { ...result, status: 'already_clear', message: 'Already empty.' },
      );
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  const retry = await screen.findByRole('button', { name: 'Retry email clear' });
  await waitFor(() => expect(retry).toBeEnabled());
  await user.click(retry);
  await screen.findByRole('button', { name: 'Send current member' });
  expect(confirmed).toBe(2);
});

it('preserves a completed clear when the separate send fails', async () => {
  const user = await prepare();
  server.use(
    http.post('/v1/sinks/:id/test', () =>
      HttpResponse.json(
        { error: { code: 'TEMPORARY', message: 'Try sending later.' } },
        { status: 503 },
      ),
    ),
  );
  await user.click(screen.getByRole('button', { name: 'Review email clear' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear retired email' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Send current member' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Send current member' }),
  );
  await screen.findByText(/Retired email is clear. Sending failed:/);
  expect(recorded.filter((row) => row.path === '/recovery')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Review email clear' })).toBeNull();
});
