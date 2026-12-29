/**
 * Mount a screen at a route, with a real router and a real query client.
 *
 * The router is real because half of what these tests check lives in it — the
 * saved-view search parameters, the member id in the path, navigating to
 * History. A test that rendered `<Review />` directly would pass while the
 * route it is reached through was broken.
 *
 * Retries are off and `gcTime` is 0 so a failing request fails once and a test
 * that finishes does not leave a timer running into the next one.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRouter,
  type RouterHistory,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { afterEach, vi } from 'vitest';
import { installBrowserSession } from '../src/api/browser-session.js';
import { parseSearch, routeTree } from '../src/router.js';

const sessionDisposers = new Set<() => void>();
afterEach(() => {
  // Disposing clears the query cache, and a mounted screen would fetch it again.
  cleanup();
  for (const dispose of sessionDisposers) dispose();
  sessionDisposers.clear();
});

/** Lets a test settle a response after navigation or a session change. */
export function deferredResponse() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Everything the shared mutation cache held at any moment, as text. */
export function watchMutations(client: QueryClient) {
  const seen: string[] = [];
  client
    .getMutationCache()
    .subscribe((event) => seen.push(JSON.stringify(event.mutation?.state ?? null)));
  return () => seen.join('\n');
}

export function mountAt(
  path: string,
  // Memory history never blocks Back. A test about a held Back needs the browser's.
  history: RouterHistory = createMemoryHistory({ initialEntries: [path] }),
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  const router = createRouter({
    routeTree,
    parseSearch,
    history,
  });
  const reload = vi.fn();
  sessionDisposers.add(installBrowserSession(queryClient, reload));
  const user = userEvent.setup();
  const view = render(
    (
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    ) as ReactElement,
  );
  return { ...view, user, router, queryClient, reload };
}

/**
 * Choose a Slack destination in the shared channel or colleague picker, once
 * the connection's `discover` answer has arrived.
 */
export async function pickSlackTarget(
  user: ReturnType<typeof userEvent.setup>,
  id: string,
  kind: 'channel' | 'user' = 'channel',
  scope: Pick<typeof screen, 'findByRole' | 'getByRole'> = screen,
) {
  if (kind === 'user') await user.click(scope.getByRole('button', { name: 'To a colleague' }));
  const select = await scope.findByRole('combobox', {
    name: kind === 'user' ? 'Person' : 'Channel',
  });
  await waitFor(() => {
    if (select.querySelector(`option[value="${id}"]`) === null) throw new Error(`no ${id} yet`);
  });
  await user.selectOptions(select, id);
}
