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
            kind: 'stackoverflow',
            connector: 'stackoverflow',
            name: 'Stack Overflow',
            authKind: 'secret',
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: { tags: ['discourse'], comments: false, enabled: false, pageSize: 100 },
      }),
    ),
  );
});

it('shows disabled collection options and saves changes without replacing tags or credentials', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const comments = await screen.findByRole('checkbox', {
    name: 'Include question and answer comments',
  });
  const recurring = screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' });
  expect(comments).not.toBeChecked();
  expect(recurring).not.toBeChecked();
  expect(screen.getByText(/Both use your Stack Exchange API quota/)).toBeVisible();
  await user.click(comments);
  await user.click(recurring);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expectedConfig: { tags: ['discourse'], comments: false, enabled: false, pageSize: 100 },
    config: { comments: true, enabled: true },
  });
  expect(recorded.filter((r) => r.path === '/v1/connections/c1/verify')).toHaveLength(1);
});

it('uses connector defaults for older configs and can turn collection off', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', credentials: [], config: { tags: ['discourse'] } }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const comments = await screen.findByRole('checkbox', {
    name: 'Include question and answer comments',
  });
  expect(comments).toBeChecked();
  expect(
    screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' }),
  ).not.toBeChecked();
  await user.click(comments);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expectedConfig: { tags: ['discourse'] },
    config: { comments: false },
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
                message: 'Public API quota exhausted. private-provider-detail',
              },
            },
            { status: 502 },
          )
        : HttpResponse.json({ ok: true, message: 'Verified', details: {} }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByRole('checkbox', { name: 'Include question and answer comments' });
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(
    'Settings saved. Verification failed. Check the Stack Overflow tags and the Stack Exchange key if supplied.',
  );
  expect(document.body).not.toHaveTextContent('private-provider-detail');
  refused = false;
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
});

it('protects unsaved options when leaving settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(
    await screen.findByRole('checkbox', { name: 'Include question and answer comments' }),
  );
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('does not expose collection controls to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Stack Overflow', level: 2 });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Stack Overflow collection' })).toBeNull(),
  );
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('keeps a refreshed collection option when saving only sync', async () => {
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const activity = await screen.findByRole('checkbox', {
    name: 'Include question and answer comments',
  });
  const sync = screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' });
  await user.click(sync);
  const config = { comments: true, enabled: false };
  server.use(http.get('/v1/connections/:id', () => HttpResponse.json({ id: 'c1', config })));
  await act(async () => queryClient.refetchQueries({ queryKey: ['connection', 'c1'] }));
  await waitFor(() => expect(activity).toBeChecked());
  expect(sync).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
    config: { enabled: true },
  });
  expect(recorded.find((r) => r.method === 'PATCH')?.body).not.toHaveProperty('config.comments');
});
it('clears verification feedback on the next checkbox edit', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const activity = await screen.findByRole('checkbox', {
    name: 'Include question and answer comments',
  });
  await user.click(activity);
  await user.click(screen.getByRole('button', { name: 'Save and verify' }));
  await screen.findByText(/Settings saved and access verified/);
  await user.click(screen.getByRole('checkbox', { name: 'Sync automatically every 15 minutes' }));
  expect(screen.queryByText(/Settings saved and access verified/)).toBeNull();
});
