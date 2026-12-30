import { screen, waitFor } from '@testing-library/react';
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
          { ...SOURCE_FIXTURES[0], kind: 'dev', connector: 'dev', name: 'DEV', authKind: 'secret' },
        ],
      }),
    ),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({ id: 'c1', credentials: [], config: { organization: 'ocmgr' } }),
    ),
  );
});
it('keeps existing sources manual until daily sync is explicitly enabled, without touching credentials or organization', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const toggle = await screen.findByRole('checkbox', { name: 'Sync daily' });
  expect(toggle).not.toBeChecked();
  expect(screen.getByText(/including replies on older articles/)).toBeVisible();
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: /^Save$/ }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      expected: { config: { enabled: null } },
      config: { enabled: true },
    }),
  );
  expect(recorded.some((r) => r.path.endsWith('/verify'))).toBe(false);
  expect(await screen.findByText('Daily sync on.')).toBeVisible();
  await user.click(toggle);
  expect(screen.queryByText('Daily sync on.')).toBeNull();
});
it('can turn daily sync off and sanitizes failed-save errors', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c1',
        credentials: [],
        config: { organization: 'ocmgr', enabled: true },
      }),
    ),
    http.patch('/v1/connections/:id', async ({ request }) => {
      recorded.push({
        method: 'PATCH',
        path: new URL(request.url).pathname,
        search: new URL(request.url).searchParams,
        body: await request.json(),
      });
      return HttpResponse.json({ error: { message: 'private-provider-detail' } }, { status: 500 });
    }),
  );
  const { user } = mountAt('/sources/c1?tab=settings');
  const toggle = await screen.findByRole('checkbox', { name: 'Sync daily' });
  expect(toggle).toBeChecked();
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: /^Save$/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not save daily sync');
  expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
    expected: { config: { enabled: true } },
    config: { enabled: false },
  });
  expect(screen.queryByText('private-provider-detail')).toBeNull();
});
it('protects unsaved changes and exposes collection controls only to owners', async () => {
  setAuth({ role: 'member' });
  mountAt('/sources/c1?tab=settings');
  await screen.findByRole('heading', { name: 'DEV', level: 2 });
  expect(screen.queryByRole('region', { name: 'DEV collection' })).toBeNull();
});
it('warns before leaving unsaved collection settings', async () => {
  const { user } = mountAt('/sources/c1?tab=settings');
  await user.click(await screen.findByRole('checkbox', { name: 'Sync daily' }));
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
});
