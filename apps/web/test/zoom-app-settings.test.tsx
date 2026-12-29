import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { CONNECTOR_FIXTURES, SOURCE_FIXTURES } from './source-fixtures.js';

const connection = {
  ...SOURCE_FIXTURES[0],
  id: 'zoom-webinars',
  name: 'Zoom webinars',
  kind: 'generic',
  connector: 'piece:zoom',
  authKind: 'oauth2',
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connectors', () =>
      HttpResponse.json({
        connectors: [
          ...CONNECTOR_FIXTURES,
          { kind: 'piece:zoom', name: 'Zoom', direction: 'source', authKind: 'oauth2' },
        ],
      }),
    ),
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: connection.id, config: { product: 'webinars' } }),
    ),
  );
});

it('replaces credentials on the existing source, clearing local secrets without exposing them in caches', async () => {
  const { user, queryClient } = mountAt('/sources/zoom-webinars?tab=settings');
  await user.click(await screen.findByText('Replace OAuth app'));
  const id = screen.getByLabelText('OAuth client ID');
  const secret = screen.getByLabelText('OAuth client secret');
  expect(id).toHaveAttribute('type', 'password');
  expect(secret).toHaveAttribute('type', 'password');
  const save = screen.getByRole('button', { name: 'Save app credentials' });
  expect(save).toBeDisabled();
  await user.type(id, 'synthetic-new-app');
  expect(save).toBeDisabled();
  await user.type(secret, 'synthetic-new-secret');
  await user.click(save);
  expect(await screen.findByRole('link', { name: 'Reconnect Zoom' })).toHaveAttribute(
    'href',
    '/connect/piece%3Azoom/start?connection=zoom-webinars&expected_workspace=ws-1&expected_user=user-1',
  );
  expect(recorded.find((r) => r.method === 'PATCH')).toMatchObject({
    body: { credentials: { clientId: 'synthetic-new-app', clientSecret: 'synthetic-new-secret' } },
  });
  expect(id).toHaveValue('');
  expect(secret).toHaveValue('');
  expect(recorded.some((r) => r.method === 'POST')).toBe(false);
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
  expect(cache).not.toMatch(/synthetic-new-app|synthetic-new-secret/);
});

it('does not offer app replacement to a non-owner', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/zoom-webinars?tab=settings');
  await screen.findByRole('heading', { name: 'Connection' });
  expect(screen.queryByText('Replace OAuth app')).toBeNull();
  expect(screen.queryByText('Webinar attendance')).toBeNull();
});

it('changes only the selected webinar attendance setting and offers an explicit reconnect', async () => {
  const { user } = mountAt('/sources/zoom-webinars?tab=settings');
  await user.click(await screen.findByText('Webinar attendance'));
  await user.selectOptions(screen.getByLabelText('Webinar attendance history'), 'all-occurrences');
  await user.click(screen.getByRole('button', { name: 'Save attendance settings' }));
  expect(
    await screen.findByRole('link', { name: 'Reconnect for occurrence history' }),
  ).toHaveAttribute(
    'href',
    '/connect/piece%3Azoom/start?connection=zoom-webinars&expected_workspace=ws-1&expected_user=user-1',
  );
  expect(recorded.find((r) => r.method === 'PATCH')).toMatchObject({
    body: { config: { webinar_attendance: 'all-occurrences' } },
  });
  expect(recorded.some((r) => r.method === 'POST')).toBe(false);
});

it('does not offer webinar occurrence settings for an Events connection', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: connection.id, config: { product: 'events' } }),
    ),
  );
  mountAt('/sources/zoom-webinars?tab=settings');
  await screen.findByText('Replace OAuth app');
  expect(screen.queryByText('Webinar attendance')).toBeNull();
});

it('sanitizes a failed response before it reaches the mutation error cache', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        { error: { code: 'CONNECTOR', message: 'synthetic-echoed-secret synthetic-echoed-app' } },
        { status: 500 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/zoom-webinars?tab=settings');
  await user.click(await screen.findByText('Replace OAuth app'));
  await user.type(screen.getByLabelText('OAuth client ID'), 'synthetic-echoed-app');
  await user.type(screen.getByLabelText('OAuth client secret'), 'synthetic-echoed-secret');
  await user.click(screen.getByRole('button', { name: 'Save app credentials' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save app credentials.');
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  expect(screen.queryByRole('link', { name: 'Reconnect Zoom' })).toBeNull();
});

it('does not leak a credential draft across source navigation', async () => {
  const other = { ...connection, id: 'zoom-events', name: 'Zoom Events' };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection, other] })),
  );
  const { user, router } = mountAt('/sources/zoom-webinars?tab=settings');
  await user.click(await screen.findByText('Replace OAuth app'));
  await user.type(screen.getByLabelText('OAuth client ID'), 'draft-app');
  await user.type(screen.getByLabelText('OAuth client secret'), 'draft-secret');
  void router.navigate({
    to: '/sources/$id',
    params: { id: 'zoom-events' },
    search: { tab: 'settings' },
  });
  await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/sources/zoom-events'));
  await user.click(screen.getByText('Replace OAuth app'));
  expect(screen.getByLabelText('OAuth client ID')).toHaveValue('');
  expect(screen.getByLabelText('OAuth client secret')).toHaveValue('');
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('keeps Zoom reconnect visible when the saved attendance setting reloads', async () => {
  let attendance = 'latest';
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: connection.id,
        config: { product: 'webinars', webinar_attendance: attendance },
      }),
    ),
    http.patch('/v1/connections/:id', async ({ request }) => {
      const { config } = (await request.json()) as { config: { webinar_attendance: string } };
      attendance = config.webinar_attendance;
      return HttpResponse.json({ id: connection.id });
    }),
  );
  const { user, queryClient } = mountAt('/sources/zoom-webinars?tab=settings');
  await user.click(await screen.findByText('Webinar attendance'));
  await user.selectOptions(screen.getByLabelText('Webinar attendance history'), 'all-occurrences');
  await user.click(screen.getByRole('button', { name: 'Save attendance settings' }));
  await waitFor(() =>
    expect(queryClient.getQueryData(['connection', connection.id])).toMatchObject({
      config: { webinar_attendance: 'all-occurrences' },
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save attendance settings' })).toBeDisabled(),
  );
  expect(screen.getByText('Webinar attendance').closest('details')).toHaveAttribute('open');
  expect(screen.getByRole('link', { name: 'Reconnect for occurrence history' })).toBeVisible();
  expect(screen.getByText(/Attendance settings saved/)).toBeVisible();
});
