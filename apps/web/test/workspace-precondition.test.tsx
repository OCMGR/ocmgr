import { BroadcastChannel as LocalChannel } from 'node:worker_threads';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it, vi } from 'vitest';
import type { AuthContext } from '../src/api/auth.js';
import { call, signOut } from '../src/api/auth.js';
import {
  installBrowserSession,
  notifySessionChange,
  workspaceDownloadHref,
  workspaceFetch,
} from '../src/api/browser-session.js';
import { api } from '../src/api/client.js';
import { activityExportHref } from '../src/api/queries/activity.js';
import { membersExportHref, selectedExportHref } from '../src/api/queries/members.js';
import { organisationsExportHref } from '../src/api/queries/organisations.js';
import { SESSION_KEY } from '../src/api/session.js';
import { deferredResponse, mountAt } from './render.js';
import { server, setAuth, WORKSPACES } from './server.js';

it('bypasses the browser HTTP cache for session discovery and workspace reads', async () => {
  const cacheMode = ({ request }: { request: Request }) =>
    HttpResponse.json({ cache: request.cache });
  server.use(http.get('/auth/context', cacheMode), http.get('/v1/settings', cacheMode));
  expect(await call('/context')).toEqual({ cache: 'no-store' });
  const response = await workspaceFetch(
    new Request(new URL('/v1/settings', globalThis.location.href)),
  );
  expect(await response.json()).toEqual({ cache: 'no-store' });
});

it('namespaces query lookups by workspace and user while retaining prefix invalidation', async () => {
  const client = new QueryClient();
  const key = ['members', { page: 1 }];
  const bind = (user: string, workspace: string) => {
    const dispose = installBrowserSession(client, vi.fn());
    client.setQueryData(SESSION_KEY, {
      signedIn: true,
      user: { id: user },
      activeWorkspaceId: workspace,
    });
    return dispose;
  };
  try {
    const first = bind('user-1', 'ws-1');
    client.setQueryData(key, 'first');
    const firstHash = client.getQueryCache().find({ queryKey: key })?.queryHash;
    expect(firstHash).toBeDefined();
    first();
    const second = bind('user-1', 'ws-2');
    expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueriesData({ queryKey: ['members'] })).toEqual([]);
    client.setQueryData(key, 'second');
    const secondHash = client.getQueryCache().find({ queryKey: key })?.queryHash;
    expect(secondHash).toBeDefined();
    expect(secondHash).not.toBe(firstHash);
    await client.invalidateQueries({ queryKey: ['members'] });
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    second();
    const third = bind('user-2', 'ws-2');
    expect(client.getQueryData(key)).toBeUndefined();
    client.setQueryData(key, 'third');
    expect(client.getQueryCache().find({ queryKey: key })?.queryHash).not.toBe(secondHash);
    third();
  } finally {
    client.clear();
  }
});

it('removes the old workspace while the new session context is still loading', async () => {
  setAuth({ workspaces: WORKSPACES });
  const { user, queryClient, reload } = mountAt('/settings');
  await screen.findByRole('textbox', { name: 'Team email domains' });
  const context = queryClient.getQueryData<AuthContext>(SESSION_KEY);
  const pending = deferredResponse();
  const started = deferredResponse();
  server.use(
    http.get('/auth/context', async () => {
      started.resolve();
      await pending.promise;
      return HttpResponse.json({ ...context, activeWorkspaceId: 'ws-2' });
    }),
  );
  try {
    await user.click(screen.getByRole('button', { name: /Lattice Community/ }));
    await user.click(screen.getByRole('menuitemradio', { name: /Second Community/ }));
    await started.promise;
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: 'Team email domains' })).toBeNull(),
    );
    expect(queryClient.getQueryData(SESSION_KEY)).toBeUndefined();
    expect(queryClient.getQueryData(['workspace-settings'])).toBeUndefined();
  } finally {
    pending.resolve();
  }
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

it('binds a stale settings draft to its original workspace and discards it on conflict refresh', async () => {
  setAuth({ workspaces: WORKSPACES });
  const { user, queryClient, reload } = mountAt('/settings');
  const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
  await waitFor(() => expect(domains).toHaveValue('lattice.dev'));
  fireEvent.change(domains, { target: { value: 'old-draft.example' } });
  const download = membersExportHref({});
  // Another tab switched the cookie's active workspace. This tab's auth cache
  // is still fresh and its editor still belongs to the first workspace.
  setAuth({ activeWorkspaceId: 'ws-2' });
  for (const href of [
    download,
    activityExportHref({}),
    organisationsExportHref({}),
    selectedExportHref(['one-member']),
  ]) {
    const url = new URL(href);
    expect(url.searchParams.get('expected_workspace')).toBe('ws-1');
    expect(url.searchParams.get('expected_user')).toBe('user-1');
    expect(url.searchParams.get('download')).toBe('1');
  }
  const requests: { workspace: string | null; user: string | null; body: unknown }[] = [];
  server.use(
    http.patch('/v1/settings', async ({ request }) => {
      requests.push({
        workspace: request.headers.get('x-ocmgr-workspace'),
        user: request.headers.get('x-ocmgr-user'),
        body: await request.json(),
      });
      return HttpResponse.json(
        { error: { code: 'CONFLICT', details: { reason: 'workspace_changed' } } },
        { status: 409 },
      );
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(requests[0]).toMatchObject({
    workspace: 'ws-1',
    user: 'user-1',
    body: { team_domains: ['old-draft.example'] },
  });
  expect(screen.queryByRole('textbox', { name: 'Team email domains' })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Your session changed');
  expect(queryClient.getQueryData(['workspace-settings'])).toBeUndefined();
  // Even a workflow surviving React unmount cannot silently adopt workspace B
  // while document navigation is delayed (mocked here).
  await expect(
    api.PATCH('/v1/settings', { body: { team_domains: ['late.example'] } }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests).toHaveLength(1);
  expect(reload).toHaveBeenCalledOnce();
});

it('gates old drafts and clears tenant caches when a background session refresh detects drift', async () => {
  setAuth({ workspaces: WORKSPACES });
  const { queryClient, reload } = mountAt('/settings');
  const domains = await screen.findByRole('textbox', { name: 'Team email domains' });
  await waitFor(() => expect(domains).toHaveValue('lattice.dev'));
  fireEvent.change(domains, { target: { value: 'discard-me.example' } });
  queryClient.setQueryData(['private-tenant-data'], { secret: 'workspace-A' });
  setAuth({ activeWorkspaceId: 'ws-2' });
  await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
  expect(reload).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(screen.queryByRole('textbox', { name: 'Team email domains' })).toBeNull(),
  );
  expect(queryClient.getQueryData(['private-tenant-data'])).toBeUndefined();
});

it('also discards drafts when another person signs in to the same workspace', async () => {
  const { user, queryClient, reload } = mountAt('/settings');
  await screen.findByRole('textbox', { name: 'Team email domains' });
  const context = queryClient.getQueryData<AuthContext>(SESSION_KEY);
  server.use(
    http.get('/auth/context', () =>
      HttpResponse.json({ ...context, user: { ...context?.user, id: 'different-user' } }),
    ),
    http.patch('/v1/settings', ({ request }) => {
      expect(request.headers.get('x-ocmgr-user')).toBe(context?.user?.id);
      return HttpResponse.json(
        { error: { code: 'CONFLICT', details: { reason: 'user_changed' } } },
        { status: 409 },
      );
    }),
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Team email domains' }), {
    target: { value: 'draft.example' },
  });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(screen.queryByRole('textbox', { name: 'Team email domains' })).toBeNull(),
  );
  expect(reload).toHaveBeenCalledOnce();
});

it.each(['demotion', 'removal'])(
  'clears the previous role’s cached data after %s',
  async (change) => {
    const { queryClient, reload } = mountAt('/settings');
    await screen.findByRole('textbox', { name: 'Team email domains' });
    queryClient.setQueryData(['private-owner-data'], { client: 'another member’s agent' });
    setAuth(change === 'demotion' ? { role: 'member' } : { workspaces: [] });
    await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
    expect(reload).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(['private-owner-data'])).toBeUndefined();
  },
);

it('binds sign-out to the displayed account and workspace', async () => {
  mountAt('/settings');
  await screen.findByRole('textbox', { name: 'Team email domains' });
  server.use(
    http.post('/auth/sign-out', ({ request }) =>
      HttpResponse.json({
        user: request.headers.get('x-ocmgr-user'),
        workspace: request.headers.get('x-ocmgr-workspace'),
      }),
    ),
  );
  expect(await signOut()).toEqual({ user: 'user-1', workspace: 'ws-1' });
});

it('rechecks the cookie on a peer session change while the current tab’s session is fresh', async () => {
  vi.stubGlobal('BroadcastChannel', LocalChannel);
  const peer = new LocalChannel('ocmgr-session');
  try {
    const { queryClient, reload } = mountAt('/settings');
    await screen.findByRole('textbox', { name: 'Team email domains' });
    const changed = vi.fn();
    peer.onmessage = changed;
    notifySessionChange(queryClient);
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    setAuth({ signedIn: false });
    peer.postMessage('changed');
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  } finally {
    peer.close();
    vi.unstubAllGlobals();
  }
});

it('binds passkey and factor management to the displayed account without sending it off-site', async () => {
  mountAt('/settings');
  await screen.findByRole('textbox', { name: 'Team email domains' });
  for (const path of ['/passkey/update-passkey', '/two-factor/generate-backup-codes']) {
    server.use(
      http.post(`/auth${path}`, ({ request }) =>
        HttpResponse.json({
          user: request.headers.get('x-ocmgr-user'),
          workspace: request.headers.get('x-ocmgr-workspace'),
        }),
      ),
    );
    expect(await call(path, {})).toEqual({ user: 'user-1', workspace: 'ws-1' });
  }
  const other = 'https://other.example/download';
  expect(() => workspaceDownloadHref(other)).toThrow('local navigation');
  await expect(workspaceFetch(new Request(other))).rejects.toThrow('local workspace');
});
