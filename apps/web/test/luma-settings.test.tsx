import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { CONNECTOR_FIXTURES, SOURCE_FIXTURES } from './source-fixtures.js';

const connection = {
  ...SOURCE_FIXTURES[0],
  id: 'luma-test',
  name: 'Luma test',
  kind: 'luma',
  connector: 'luma',
  lastVerify: {
    ok: true,
    checkedAt: '2026-10-31T10:00:00Z',
    message: 'Luma calendar verified.',
    details: { trustEmails: false, calendar: { id: 'cal-test', name: 'Test' } },
  },
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connectors', () =>
      HttpResponse.json({
        connectors: [
          ...CONNECTOR_FIXTURES,
          { kind: 'luma', name: 'Luma', webhook: true, direction: 'source' },
        ],
      }),
    ),
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
    http.get('/v1/connections/:id', () => HttpResponse.json({ id: connection.id, config: {} })),
  );
});

it('updates only the supplied Luma credential, clears it and keeps secrets out of query/mutation caches', async () => {
  const { user, queryClient } = mountAt('/sources/luma-test?tab=settings');
  await user.click(await screen.findByText('Replace calendar API key'));
  const apiKey = screen.getByLabelText('Calendar API key');
  const secret = screen.getByLabelText('Webhook signing secret');
  expect(apiKey).toHaveAttribute('type', 'password');
  expect(secret).toHaveAttribute('type', 'password');
  expect(screen.getByRole('button', { name: 'Save signing secret' })).toBeDisabled();
  await user.type(secret, 'whsec_synthetic-only');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  expect(await screen.findByText('Credentials saved.')).toBeVisible();
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    credentials: { webhookSecret: 'whsec_synthetic-only' },
  });
  expect(secret).toHaveValue('');
  expect(apiKey).toHaveValue('');
  const cache = JSON.stringify({
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.state),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((m) => m.state),
  });
  expect(cache).not.toContain('whsec_synthetic-only');
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  await user.type(apiKey, 'synthetic-replacement-key');
  await user.click(screen.getByRole('button', { name: 'Save API key' }));
  await waitFor(() => expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(2));
  expect(recorded.filter((r) => r.method === 'PATCH')[1]?.body).toEqual({
    credentials: { apiKey: 'synthetic-replacement-key' },
  });
});

it('reports failed credential writes locally with a safe message', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        { error: { code: 'CONNECTOR', message: 'synthetic-private-provider-detail' } },
        { status: 500 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/luma-test?tab=settings');
  const secret = await screen.findByLabelText('Webhook signing secret');
  await user.type(secret, 'synthetic-private-provider-detail');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the credential.');
  expect(screen.queryByText('synthetic-private-provider-detail')).toBeNull();
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

it('stops saying a credential was saved once a new value is typed', async () => {
  const { user } = mountAt('/sources/luma-test?tab=settings');
  await user.click(await screen.findByText('Replace calendar API key'));
  const secret = screen.getByLabelText('Webhook signing secret');
  await user.type(secret, 'whsec_synthetic-only');
  await user.click(screen.getByRole('button', { name: 'Save signing secret' }));
  expect(await screen.findByText('Credentials saved.')).toBeVisible();
  await user.type(secret, 'x');
  expect(screen.queryByText('Credentials saved.')).toBeNull();
});

it('reads a missing check-in or join-link click as not having happened', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({
        ok: true,
        connectionId: connection.id,
        kind: 'luma',
        connector: 'luma',
        targets: [],
        details: {
          roster: {
            eventId: 'evt-test',
            observedAt: '2026-10-31T10:00:00Z',
            nextCursor: null,
            guests: [
              {
                guestId: 'gst-1',
                status: 'approved',
                registeredAt: null,
                checkedInAt: null,
                joinedAt: null,
              },
            ],
          },
        },
      }),
    ),
  );
  const { user } = mountAt('/sources/luma-test?tab=settings');
  await user.type(await screen.findByLabelText('Luma event ID'), 'evt-test');
  await user.click(screen.getByRole('button', { name: 'Read guest status' }));
  expect(await screen.findByText('Not checked in')).toBeVisible();
  expect(screen.getByText('Not clicked')).toBeVisible();
  expect(screen.queryByText('Unavailable')).toBeNull();
});

it('does not expose credential editing to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/luma-test?tab=settings');
  await screen.findByRole('heading', { name: 'Connection' });
  expect(screen.queryByLabelText('Calendar API key')).toBeNull();
  expect(screen.queryByLabelText('Webhook signing secret')).toBeNull();
});

it('treats conservative email trust as policy, not missing provider access', async () => {
  mountAt('/sources/luma-test');
  await screen.findByRole('heading', { name: 'What this connection can do' });
  expect(screen.queryByText(/No: Trust emails/)).toBeNull();
  expect(screen.queryByText(/capability missing/)).toBeNull();
});

it('discards a signing-secret draft when switching between Luma connections', async () => {
  const second = { ...connection, id: 'luma-second', name: 'Second calendar' };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection, second] })),
  );
  const { user, router } = mountAt('/sources/luma-test?tab=settings');
  await user.type(
    await screen.findByLabelText('Webhook signing secret'),
    'belongs-to-first-source',
  );
  void router.navigate({
    to: '/sources/$id',
    params: { id: 'luma-second' },
    search: { tab: 'settings' },
  });
  await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/luma-second'));
  expect(await screen.findByLabelText('Webhook signing secret')).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Save signing secret' })).toBeDisabled();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});
