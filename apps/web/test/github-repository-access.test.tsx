import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

let calls: string[];
beforeEach(() => {
  reset();
  calls = [];
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...SOURCE_FIXTURES[0],
            kind: 'github',
            connector: 'github',
            name: 'GitHub',
            authKind: 'secret',
          },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', credentials: [], config: { org: 'OCMGR' } }),
    ),
    http.get('/v1/connections/:id/discover', ({ request }) => {
      calls.push(request.headers.get('X-OCMGR-Evaluation-Intent') ?? 'missing');
      return HttpResponse.json({
        connectionId: 'c1',
        kind: 'github',
        connector: 'github',
        details: { secret: 'never-render-details' },
        targets: [
          { kind: 'repo', id: 'OCMGR/ocmgr', name: 'ocmgr', selectable: false, note: 'private' },
          {
            kind: 'repo',
            id: 'OCMGR/public-demo',
            name: 'public-demo',
            selectable: false,
            note: 'public, archived',
          },
          { kind: 'user', id: 'never-render-user', name: 'not a repository', selectable: true },
        ],
      });
    }),
  );
});

it('checks only on request, sends evaluation intent and lists repository identifiers without importing or changing access', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const button = await screen.findByRole('button', { name: 'Check repository access' });
  expect(calls).toEqual([]);
  await user.click(button);
  expect(await screen.findByText('2 repositories found.')).toBeVisible();
  expect(screen.getByText('OCMGR/ocmgr')).toBeVisible();
  expect(screen.getByText(/public, archived/)).toBeVisible();
  expect(screen.getByText(/saved import filters/)).toBeVisible();
  expect(screen.queryByText('never-render-details')).toBeNull();
  expect(screen.queryByText('never-render-user')).toBeNull();
  expect(calls).toEqual(['evaluate']);
  expect(recorded.some((request) => ['POST', 'PATCH', 'DELETE'].includes(request.method))).toBe(
    false,
  );
});

it('explains empty access without claiming the provider denied a particular repository', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({
        connectionId: 'c1',
        kind: 'github',
        connector: 'github',
        targets: [],
        details: {},
      }),
    ),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByRole('button', { name: 'Check repository access' }));
  expect(
    await screen.findByText('No repositories found with the current access and filters.'),
  ).toBeVisible();
});

it('sanitizes errors and removes stale repository results on a failed recheck', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const button = await screen.findByRole('button', { name: 'Check repository access' });
  await user.click(button);
  await screen.findByText('OCMGR/ocmgr');
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({ error: { message: 'private-provider-token' } }, { status: 500 }),
    ),
  );
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not check repository access');
  expect(screen.queryByText('private-provider-token')).toBeNull();
  await waitFor(() => expect(screen.queryByText('OCMGR/ocmgr')).toBeNull());
});

it('does not expose discovery controls or make provider requests for ordinary members', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'GitHub', level: 2 });
  expect(screen.queryByRole('region', { name: 'GitHub repository access' })).toBeNull();
  expect(calls).toEqual([]);
});
