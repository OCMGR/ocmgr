import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            kind: 'discord',
            connector: 'discord',
            name: 'Discord',
            authKind: 'secret',
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: { guildId: '1565705540858810518', messages: false, enabled: false, pageSize: 100 },
      }),
    ),
  );
});

it('shows disabled collection options and saves changes without replacing server or credentials', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const messages = await screen.findByRole('checkbox', {
    name: 'Read message activity',
  });
  const recurring = screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' });
  expect(messages).not.toBeChecked();
  expect(recurring).not.toBeChecked();
  expect(screen.getByText(/It is not a message/)).toBeVisible();
  await user.click(messages);
  await user.click(recurring);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expectedConfig: {
      guildId: '1565705540858810518',
      messages: false,
      enabled: false,
      pageSize: 100,
    },
    config: { messages: true, enabled: true },
  });
  expect(recorded.filter((r) => r.path === '/v1/connections/c1/verify')).toHaveLength(1);
});

it('uses connector defaults for older configs and can turn collection off', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', credentials: [], config: { guildId: '1565705540858810518' } }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const messages = await screen.findByRole('checkbox', {
    name: 'Read message activity',
  });
  expect(messages).toBeChecked();
  expect(
    screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' }),
  ).not.toBeChecked();
  await user.click(messages);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expectedConfig: { guildId: '1565705540858810518' },
    config: { messages: false },
  });
});

it('distinguishes a saved setting from verification failure and permits retry', async () => {
  let refused = true;
  server.use(
    http.post('/v1/connections/:id/verify', () =>
      refused
        ? HttpResponse.json(
            {
              error: {
                code: 'CONNECTOR',
                message: 'Server Members Intent is required. private-provider-detail',
              },
            },
            { status: 502 },
          )
        : HttpResponse.json({ ok: true, message: 'Verified', details: {} }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('checkbox', { name: 'Read message activity' });
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(
    'Settings saved. Verification failed. Check the Discord server ID and that the bot is installed on that server.',
  );
  expect(document.body).not.toHaveTextContent('private-provider-detail');
  refused = false;
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
});

it('protects unsaved options when leaving settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByRole('checkbox', { name: 'Read message activity' }));
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('does not expose collection controls to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Discord', level: 2 });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Discord collection' })).toBeNull(),
  );
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('keeps a refreshed collection option when saving only sync', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const activity = await screen.findByRole('checkbox', { name: 'Read message activity' });
  const sync = screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' });
  await user.click(sync);
  const config = { messages: true, enabled: false };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })));
  await act(async () => queryClient.refetchQueries({ queryKey: ['connection', 'c1'] }));
  await waitFor(() => expect(activity).toBeChecked());
  expect(sync).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: { enabled: true },
  });
  expect(recorded.find((r) => r.method === 'PATCH')?.body).not.toHaveProperty('config.messages');
});
it('clears verification feedback on the next checkbox edit', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const activity = await screen.findByRole('checkbox', { name: 'Read message activity' });
  await user.click(activity);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  await user.click(screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' }));
  expect(screen.queryByText(/Settings saved and access verified/)).toBeNull();
});

it('refreshes a rejected configuration before retrying without losing the sync edit', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const messages = await screen.findByRole('checkbox', { name: 'Read message activity' });
  const sync = screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' });
  await user.click(sync);
  const latest = { messages: true, enabled: false, guildId: '1565705540858810518' };
  const attempts: unknown[] = [];
  server.use(
    http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config: latest })),
    http.patch('/v1/connections/:id', async ({ request }) => {
      attempts.push(await request.json());
      if (attempts.length === 1)
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Settings changed.' } },
          { status: 409 },
        );
      return HttpResponse.json({ id: 'c1', config: { ...latest, enabled: true } });
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText('Settings changed.');
  expect(messages).toBeChecked();
  expect(sync).toBeChecked();
  expect(recorded.some((r) => r.path.endsWith('/verify'))).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(attempts[1]).toEqual({ expectedConfig: latest, config: { enabled: true } });
});

it('saves again after a verify restores the authorization and rewrites the stored config', async () => {
  let config: Record<string, unknown> = {
    messages: false,
    enabled: false,
    _reauthPriorStatus: 'active',
  };
  const expected: unknown[] = [];
  server.use(
    http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })),
    http.patch('/v1/connections/:id', async ({ request }) => {
      const body = (await request.json()) as Record<'config' | 'expectedConfig', object>;
      expected.push(body.expectedConfig);
      config = { ...config, ...body.config };
      return HttpResponse.json({ id: 'c1', config });
    }),
    http.post('/v1/connections/:id/verify', () => {
      const { _reauthPriorStatus: _, ...rest } = config;
      config = rest;
      return HttpResponse.json({ ok: true, message: 'Connected.' });
    }),
  );
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByRole('checkbox', { name: 'Read message activity' }));
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  await waitFor(() =>
    expect(queryClient.getQueryData(['connection', 'c1'])).toMatchObject({
      config: { messages: true, enabled: false },
    }),
  );
  await waitFor(() =>
    expect(queryClient.getQueryData(['connection', 'c1'])).not.toHaveProperty(
      'config._reauthPriorStatus',
    ),
  );
  await user.click(screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' }));
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await waitFor(() => expect(expected).toHaveLength(2));
  expect(expected[1]).toEqual({ messages: true, enabled: false });
});
