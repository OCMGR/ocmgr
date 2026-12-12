import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, server, setAuth, WORKSPACES } from './server.js';

it('shows no-workspace only with zero memberships', async () => {
  setAuth({ activeWorkspaceId: null, workspaces: [] });
  mountAt('/review');
  expect(await screen.findByText(/does not belong to a workspace/)).toBeVisible();
  expect(recorded.some((r) => r.path === '/auth/organization/set-active')).toBe(false);
});
it('selects a sole membership and reloads before mounting workspace queries', async () => {
  setAuth({ activeWorkspaceId: null, workspaces: WORKSPACES.slice(0, 1) });
  const { reload, unmount } = mountAt('/review');
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  const switches = recorded.filter((r) => r.path === '/auth/organization/set-active');
  expect(switches).toHaveLength(1);
  expect(switches[0]?.body).toEqual({ organizationId: 'ws-1' });
  expect(recorded.some((r) => r.path.startsWith('/v1/'))).toBe(false);
  unmount();
  mountAt('/');
  await screen.findByRole('navigation', { name: 'Sections' });
  expect(screen.queryByText(/does not belong to a workspace/)).toBeNull();
});
it('lets a person with three memberships choose before loading any community', async () => {
  setAuth({
    activeWorkspaceId: null,
    workspaces: [
      ...WORKSPACES,
      { id: 'ws-3', name: 'Third Community', slug: 'third', role: 'owner' },
    ],
  });
  const { user, reload, unmount } = mountAt('/review');
  expect(await screen.findByRole('heading', { name: 'Choose a workspace' })).toBeVisible();
  expect(screen.getAllByRole('button')).toHaveLength(3);
  expect(recorded.some((r) => r.path.startsWith('/v1/'))).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Third Community owner' }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(recorded.some((r) => r.path.startsWith('/v1/'))).toBe(false);
  unmount();
  mountAt('/');
  await screen.findByRole('navigation', { name: 'Sections' });
  expect(recorded.find((r) => r.path === '/auth/organization/set-active')?.body).toEqual({
    organizationId: 'ws-3',
  });
});
it('offers a retry after a sole workspace fails without automatically looping', async () => {
  setAuth({ activeWorkspaceId: null, workspaces: WORKSPACES.slice(0, 1) });
  let calls = 0;
  server.use(
    http.post('/auth/organization/set-active', () => {
      calls++;
      return HttpResponse.json({ message: 'Unavailable' }, { status: 503 });
    }),
  );
  const { user } = mountAt('/');
  expect(await screen.findByRole('alert')).toHaveTextContent('Select it to try again');
  expect(calls).toBe(1);
  await user.click(screen.getByRole('button', { name: 'Lattice Community owner' }));
  await waitFor(() => expect(calls).toBe(2));
});
