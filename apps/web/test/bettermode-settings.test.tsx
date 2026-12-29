import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(() => {
  reset();
  server.use(
    http.post('/v1/connections/:id/backfill', async ({ request }) => {
      recorded.push({
        method: 'POST',
        path: new URL(request.url).pathname,
        search: new URLSearchParams(),
        body: await request.json(),
      });
      return HttpResponse.json(
        { status: 'enqueued', job_id: 'synthetic-import-job' },
        { status: 202 },
      );
    }),
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            kind: 'bettermode',
            connector: 'bettermode',
            name: 'Bettermode',
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: {
          networkId: 'network-test',
          region: 'eu',
          pageSize: 20,
          spaceIds: ['space-a'],
        },
      }),
    ),
  );
});

it('saves only a normalized scope and restarts separately with a null cursor', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Space IDs');
  expect(input).toHaveValue('space-a');
  await user.clear(input);
  await user.type(input, 'space-b\n space-a\nspace-b');
  expect(screen.getByRole('button', { name: 'Restart import' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Save scope' }));
  await screen.findByText(/Space scope saved/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { spaceIds: ['space-a'] } },
    config: { spaceIds: ['space-a', 'space-b'] },
  });
  expect(recorded.some((r) => r.method === 'POST')).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Restart import' }));
  await screen.findByText(/Import queued from the beginning/);
  expect(recorded.find((r) => r.path.endsWith('/backfill'))?.body).toEqual({ cursor: null });
  await user.click(screen.getByRole('link', { name: 'Runs' }));
  expect(screen.queryByRole('dialog', { name: 'Please wait' })).toBeNull();
});

it.each([
  ['no_worker', 'No worker is available. Start a worker, then retry.'],
  ['dry_run', 'Import was not started. Retry with dry-run mode off.'],
])('does not claim a %s restart was queued', async (status, hint) => {
  server.use(
    http.post('/v1/connections/:id/backfill', () => HttpResponse.json({ status }, { status: 202 })),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await screen.findByLabelText('Space IDs');
  await user.click(screen.getByRole('button', { name: 'Restart import' }));
  await screen.findByText(hint);
  expect(screen.queryByText(/Import queued from the beginning/)).toBeNull();
});

it('clears the scope to all readable spaces without replacing credentials or network', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.clear(await screen.findByLabelText('Space IDs'));
  await user.click(screen.getByRole('button', { name: 'Save scope' }));
  await screen.findByText(/Space scope saved/);
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { spaceIds: ['space-a'] } },
    config: { spaceIds: [] },
  });
});

it('refuses malformed and oversized scope lists locally', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Space IDs');
  await user.clear(input);
  await user.type(input, 'space-a,space-b');
  expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled();
  await user.clear(input);
  await user.paste(Array.from({ length: 101 }, (_, i) => `space-${i}`).join('\n'));
  expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});

it('retains failed drafts and sanitizes errors before rendering or caching', async () => {
  server.use(
    http.patch('/v1/connections/:id', () =>
      HttpResponse.json(
        {
          error: {
            code: 'CONNECTOR',
            message: 'provider-private-value',
          },
        },
        { status: 502 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Space IDs');
  await user.clear(input);
  await user.type(input, 'space-b');
  await user.click(screen.getByRole('button', { name: 'Save scope' }));
  await screen.findByText(/Could not save the space scope/);
  expect(input).toHaveValue('space-b');
  expect(screen.getByRole('button', { name: 'Restart import' })).toBeDisabled();
  expect(
    JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain('provider-private-value');
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
});

it('locks editing and restart while saving', async () => {
  let release: () => void = () => {};
  server.use(
    http.patch('/v1/connections/:id', async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return HttpResponse.json({ id: 'c1' });
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Space IDs');
  await user.clear(input);
  await user.type(input, 'space-b');
  await user.click(screen.getByRole('button', { name: 'Save scope' }));
  await waitFor(() => expect(input).toBeDisabled());
  expect(screen.getByRole('button', { name: 'Please wait…' })).toBeDisabled();
  release();
  await screen.findByText(/Space scope saved/);
});

it('does not expose scope settings to non-owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'Bettermode', level: 2 });
  expect(screen.queryByLabelText('Space IDs')).toBeNull();
  expect(recorded.some((r) => r.path === '/v1/connections/c1' || r.method === 'PATCH')).toBe(false);
});

it('keeps equivalent space lists clean and restart available', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        config: { networkId: 'test', spaceIds: ['space-a', 'space-b'] },
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const input = await screen.findByLabelText('Space IDs');
  await user.clear(input);
  await user.paste(' space-b\nspace-a\nspace-b\n');
  expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Restart import' })).toBeEnabled();
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  await waitFor(() => expect(screen.queryByLabelText('Space IDs')).toBeNull());
});
