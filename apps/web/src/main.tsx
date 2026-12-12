/**
 * The entry point: the query client and router share the document's session.
 *
 * Authentication failures and missing resources are not retried; other reads
 * get one retry to avoid delaying the error. `refetchOnWindowFocus` stays on:
 * a reviewer returning to the tab should not decide a stale queue.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installBrowserSession } from './api/browser-session.js';
import { ApiError } from './api/client.js';
import { reloadForMissingChunk } from './lib/chunk-reload.js';
import { router } from './router.js';
import { Boundary } from './ui/Boundary.js';
import './theme.css';

window.addEventListener('vite:preloadError', (event) => {
  if (reloadForMissingChunk()) event.preventDefault();
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: (count, error) =>
        // A 401, 403 or 404 is an answer, not a flake. Retrying it only
        // delays the message explaining why the request was refused.
        error instanceof ApiError && (error.isAuth || error.status === 404) ? false : count < 1,
    },
    mutations: { retry: 0 },
  },
});

const root = document.getElementById('root');
installBrowserSession(queryClient);
if (root === null) throw new Error('index.html has no #root');

// React's default caught-error handler prints the original exception.
createRoot(root, import.meta.env.PROD ? { onCaughtError: () => {} } : undefined).render(
  <StrictMode>
    <Boundary>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </Boundary>
  </StrictMode>,
);
