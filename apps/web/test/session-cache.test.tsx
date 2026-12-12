import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { useArchiveTrackedLink } from '../src/api/links.js';
import { queueKey } from '../src/api/queries/keys.js';
import { useDecide } from '../src/api/queries/review.js';
import {
  CONNECTORS_KEY,
  SESSION_KEY,
  useConnectors,
  useSession,
  useSignOut,
  useSwitchWorkspace,
} from '../src/api/session.js';
import { clearSessionData } from '../src/api/session-cache.js';
import { server } from './server.js';

function fixture() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: Infinity } },
  });
  let workspace = 'first';
  server.use(
    http.get('/auth/context', () =>
      HttpResponse.json({
        signedIn: true,
        activeWorkspaceId: workspace,
        methods: { magicLink: false, github: false, slack: false },
      }),
    ),
    http.post('/auth/organization/set-active', () => {
      workspace = 'second';
      return HttpResponse.json({});
    }),
    http.post('/auth/sign-out', () => HttpResponse.json({})),
    http.get('/auth/oauth/connectors', () =>
      HttpResponse.json({
        mcpUrl: `https://example.com/mcp/${workspace}`,
        oauth: true,
        connectors: [],
      }),
    ),
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

it('refreshes mounted agent settings when the active workspace changes', async () => {
  const { wrapper } = fixture();
  const { result } = renderHook(
    () => ({
      session: useSession(),
      connectors: useConnectors(),
      switchWorkspace: useSwitchWorkspace(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.connectors.data?.mcpUrl).toContain('/first'));
  await act(() => result.current.switchWorkspace.mutateAsync('second'));
  await waitFor(() => {
    expect(result.current.session.data?.activeWorkspaceId).toBe('second');
    expect(result.current.connectors.data?.mcpUrl).toContain('/second');
  });
});

it('removes auth-scoped workspace data as well as graph data on sign-out', async () => {
  const { client, wrapper } = fixture();
  sessionStorage.setItem('ocmgr.review.pendingReason.ws-1', 'Legacy draft');
  sessionStorage.setItem('ocmgr.review.pendingReason.["reviewer","ws-1"]', 'Private draft');
  client.setQueryData(CONNECTORS_KEY, { mcpUrl: 'private-workspace' });
  client.setQueryData(['auth', 'members', 'workspace'], [{ email: 'private@example.com' }]);
  client.setQueryData(['auth', 'invitations', 'workspace'], [{ email: 'invite@example.com' }]);
  client.setQueryData(['members'], ['private-member']);
  const methods = { magicLink: true, github: false, slack: false };
  client.setQueryData(SESSION_KEY, {
    signedIn: true,
    methods,
    user: { email: 'private@example.com' },
  });
  const { result } = renderHook(() => useSignOut(), { wrapper });
  await act(() => result.current.mutateAsync());
  expect(sessionStorage.getItem('ocmgr.review.pendingReason.ws-1')).toBeNull();
  expect(sessionStorage.getItem('ocmgr.review.pendingReason.["reviewer","ws-1"]')).toBeNull();
  expect(client.getQueryData(CONNECTORS_KEY)).toBeUndefined();
  expect(client.getQueryData(['auth', 'members', 'workspace'])).toBeUndefined();
  expect(client.getQueryData(['auth', 'invitations', 'workspace'])).toBeUndefined();
  expect(client.getQueryData(['members'])).toBeUndefined();
  expect(client.getQueryData(SESSION_KEY)).toEqual({ signedIn: false, methods });
});

it.each(['workspace', 'sign-out', 'same-session'] as const)(
  'keeps delayed review rollback within its original session (%s)',
  async (boundary) => {
    const { client, wrapper } = fixture();
    const key = queueKey({ status: 'open' });
    client.setQueryDefaults(key, { gcTime: Infinity });
    const original = {
      pages: [{ items: [{ id: 'review-A', email: 'private@example.com' }], total: 1 }],
      pageParams: [undefined],
    };
    const replacement = { pages: [{ items: [], total: 0 }], pageParams: [undefined] };
    client.setQueryData(key, original);
    let release: () => void = () => {};
    const responseReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    server.use(
      http.post('/v1/review/:id', async () => {
        requested = true;
        await responseReady;
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'The review changed' } },
          { status: 409 },
        );
      }),
    );
    const { result } = renderHook(
      () => ({
        decide: useDecide({ status: 'open' }),
        switchWorkspace: useSwitchWorkspace(),
        signOut: useSignOut(),
      }),
      { wrapper },
    );
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = result.current.decide
        .mutateAsync({ id: 'review-A', decision: 'skip', reason: '' })
        .catch((error: unknown) => error);
    });
    await waitFor(() => expect(requested).toBe(true));
    expect(client.getQueryData(key)).toEqual(replacement);
    expect(
      client
        .getMutationCache()
        .getAll()
        .some((m) => JSON.stringify(m.state.context)?.includes('private@example.com')),
    ).toBe(true);
    if (boundary === 'workspace') {
      await act(() => result.current.switchWorkspace.mutateAsync('second'));
      client.setQueryData(key, replacement);
    } else if (boundary === 'sign-out') {
      await act(() => result.current.signOut.mutateAsync());
      expect(client.getQueryData(key)).toBeUndefined();
    }
    await act(async () => {
      release();
      expect(await pending).toBeInstanceOf(Error);
    });
    expect(client.getQueryData(key)).toEqual(
      boundary === 'same-session' ? original : boundary === 'workspace' ? replacement : undefined,
    );
    if (boundary !== 'same-session') expect(client.getMutationCache().getAll()).toHaveLength(0);
    client.clear();
  },
);

it.each([0, 1])(
  'isolates concurrent decision rollbacks when decision %i fails first',
  async (first) => {
    const { client, wrapper } = fixture();
    const key = queueKey({ status: 'open' });
    client.setQueryDefaults(key, { gcTime: Infinity });
    client.setQueryData(key, {
      pages: [{ items: [{ id: 'review-A' }, { id: 'review-B' }, { id: 'review-C' }], total: 3 }],
      pageParams: [undefined],
    });
    const releases = new Map<string, () => void>();
    server.use(
      http.post('/v1/review/:id', async ({ params }) => {
        await new Promise<void>((resolve) => releases.set(String(params.id), resolve));
        return HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'The review changed' } },
          { status: 409 },
        );
      }),
    );
    const { result } = renderHook(() => useDecide({ status: 'open' }), { wrapper });
    const pending: Promise<unknown>[] = [];
    for (const id of ['review-A', 'review-B']) {
      act(() => {
        pending.push(
          result.current.mutateAsync({ id, decision: 'skip', reason: '' }).catch(() => {}),
        );
      });
      await waitFor(() => expect(releases.has(`${id}:decide`)).toBe(true));
    }
    const page = () =>
      client.getQueryData<{ pages: { items: { id: string }[]; total: number }[] }>(key)?.pages[0];
    expect(page()?.items.map((item) => item.id)).toEqual(['review-C']);
    await act(async () => {
      releases.get(first === 0 ? 'review-A:decide' : 'review-B:decide')?.();
      await pending[first];
    });
    expect(page()?.items.map((item) => item.id)).toEqual([
      first === 0 ? 'review-A' : 'review-B',
      'review-C',
    ]);
    expect(page()?.total).toBe(2);
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    await act(async () => {
      releases.get(first === 0 ? 'review-B:decide' : 'review-A:decide')?.();
      await pending[1 - first];
    });
    expect(page()?.items.map((item) => item.id)).toEqual(['review-A', 'review-B', 'review-C']);
    expect(page()?.total).toBe(3);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    client.clear();
  },
);

it('refetches the current session after a decision even with an older session decision pending', async () => {
  const { client, wrapper } = fixture();
  const key = queueKey({ status: 'open' });
  client.setQueryDefaults(key, { gcTime: Infinity });
  const seed = (id: string) =>
    client.setQueryData(key, {
      pages: [{ items: [{ id }], total: 1 }],
      pageParams: [undefined],
    });
  let release: () => void = () => {};
  let requested = false;
  server.use(
    http.post('/v1/review/:id', async ({ params }) => {
      if (params.id === 'old:decide') {
        requested = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'changed' } },
        { status: 409 },
      );
    }),
  );
  seed('old');
  const { result } = renderHook(() => useDecide({ status: 'open' }), { wrapper });
  let old: Promise<unknown> = Promise.resolve();
  act(() => {
    old = result.current.mutateAsync({ id: 'old', decision: 'skip', reason: '' }).catch(() => {});
  });
  await waitFor(() => expect(requested).toBe(true));
  act(() => {
    clearSessionData(client);
    seed('new');
  });
  const nextSession = renderHook(() => useDecide({ status: 'open' }), { wrapper });
  await act(async () => {
    await nextSession.result.current
      .mutateAsync({ id: 'new', decision: 'skip', reason: '' })
      .catch(() => {});
  });
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  await act(async () => {
    release();
    await old;
  });
  expect(client.getQueryData(key)).toEqual({
    pages: [{ items: [{ id: 'new' }], total: 1 }],
    pageParams: [undefined],
  });
  client.clear();
});

it('waits for decisions whose optimistic setup is still awaiting query cancellation', async () => {
  const { client, wrapper } = fixture();
  const key = queueKey({ status: 'open' });
  client.setQueryDefaults(key, { gcTime: Infinity });
  client.setQueryData(key, {
    pages: [{ items: [{ id: 'first' }, { id: 'second' }], total: 2 }],
    pageParams: [undefined],
  });
  let releaseSetup: () => void = () => {};
  const setupGate = new Promise<void>((resolve) => {
    releaseSetup = resolve;
  });
  const originalCancel = client.cancelQueries.bind(client);
  const cancel = vi
    .spyOn(client, 'cancelQueries')
    .mockImplementationOnce(originalCancel)
    .mockImplementationOnce(() => setupGate);
  let releaseFirst: () => void = () => {};
  let requested = false;
  server.use(
    http.post('/v1/review/:id', async ({ params }) => {
      if (params.id === 'first:decide') {
        requested = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return HttpResponse.json(
        { error: { code: 'CONFLICT', message: 'changed' } },
        { status: 409 },
      );
    }),
  );
  const { result } = renderHook(() => useDecide({ status: 'open' }), { wrapper });
  const pending: Promise<unknown>[] = [];
  act(() => {
    pending.push(
      result.current.mutateAsync({ id: 'first', decision: 'skip', reason: '' }).catch(() => {}),
    );
  });
  await waitFor(() => expect(requested).toBe(true));
  act(() => {
    pending.push(
      result.current.mutateAsync({ id: 'second', decision: 'skip', reason: '' }).catch(() => {}),
    );
  });
  await waitFor(() => expect(cancel).toHaveBeenCalledTimes(2));
  await act(async () => {
    releaseFirst();
    await pending[0];
  });
  expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  await act(async () => {
    releaseSetup();
    await pending[1];
  });
  expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  cancel.mockRestore();
  client.clear();
});

it('keeps a late archive response out of the cache after a session change', async () => {
  const { client, wrapper } = fixture();
  const id = 'previous-link';
  const key = ['tracked-link', id];
  client.setQueryDefaults(key, { gcTime: Infinity });
  let requested = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post('/v1/tracked-links/:id/archive', async () => {
      requested = true;
      await gate;
      return HttpResponse.json({ id });
    }),
  );
  const { result } = renderHook(useArchiveTrackedLink, { wrapper });
  await act(async () => {
    const archived = result.current.mutateAsync({ id });
    await waitFor(() => expect(requested).toBe(true));
    clearSessionData(client);
    release();
    await archived;
  });
  expect(client.getQueryData(key)).toBeUndefined();
  client.clear();
});
