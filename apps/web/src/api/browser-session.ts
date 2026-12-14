import { hashKey, type QueryClient } from '@tanstack/react-query';
import type { AuthContext } from './auth.js';
import { clearSessionData, isSessionKey, SESSION_KEY } from './session-cache.js';

interface Binding {
  client: QueryClient;
  identity?: string;
  workspace?: string;
  userId?: string;
  channel?: BroadcastChannel;
  changed: boolean;
  destination?: 'billing';
}

let active: Binding | undefined;
const bindings = new WeakMap<QueryClient, Binding>();

/** Installed once per document, before any tenant UI can mount. */
export function installBrowserSession(
  client: QueryClient,
  reload = (destination?: 'billing') =>
    globalThis.location.replace(
      new URL(
        destination === 'billing'
          ? `${import.meta.env?.BASE_URL ?? '/'}settings?section=billing`
          : (import.meta.env?.BASE_URL ?? '/'),
        globalThis.location.href,
      ).toString(),
    ),
) {
  const defaults = client.getDefaultOptions();
  const binding: Binding = { client, changed: false };
  const refresh = () => void client.refetchQueries({ queryKey: SESSION_KEY });
  if (typeof window.BroadcastChannel === 'function') {
    binding.channel = new window.BroadcastChannel('ocmgr-session');
    binding.channel.onmessage = refresh;
  }
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) refresh();
  };
  window.addEventListener('pageshow', restored);
  active = binding;
  bindings.set(client, binding);
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    const key = event.query.queryKey;
    if (!isSessionKey(key)) return;
    const context = event.query.state.data as AuthContext | undefined;
    if (context === undefined || binding.changed) return;
    const identity = JSON.stringify([
      context.signedIn,
      context.user?.id ?? null,
      context.activeWorkspaceId ?? null,
      context.workspaces?.find((w) => w.id === context.activeWorkspaceId)?.role ?? null,
    ]);
    if (binding.identity === undefined) {
      binding.identity = identity;
      // Frame waits for this first answer before mounting tenant queries.
      // Keep partial-key invalidation intact and bind lookups to the original
      // user, workspace and role. Context itself must still detect changes.
      client.setDefaultOptions({
        ...defaults,
        queries: {
          ...defaults.queries,
          queryKeyHashFn: (key) => hashKey(isSessionKey(key) ? key : [identity, key]),
        },
      });
      if (context.signedIn && context.user) binding.userId = context.user.id;
      if (context.signedIn && context.activeWorkspaceId)
        binding.workspace = context.activeWorkspaceId;
    } else if (binding.identity !== identity) {
      // Keep the old request binding: async workflows can survive unmounting.
      // Reload destroys those workflows as well as every cached query/draft.
      binding.changed = true;
      clearSessionData(client);
      reload(binding.destination);
    }
  });
  return () => {
    window.removeEventListener('pageshow', restored);
    binding.channel?.close();
    unsubscribe();
    if (bindings.get(client) === binding) {
      bindings.delete(client);
      // Prefix searches use the original keys, bypassing queryKeyHashFn.
      // A client reused after teardown must have no entries from this document.
      client.clear();
      client.setDefaultOptions(defaults);
    }
    if (active === binding) active = undefined;
  };
}

/** Never adopt an unscoped preference from an earlier login on this browser. */
export function workspaceStorageKey(client: QueryClient, key: string): string | undefined {
  const binding = bindings.get(client);
  if (!binding?.userId || !binding.workspace || binding.changed) return undefined;
  return `${key}.${JSON.stringify([binding.userId, binding.workspace])}`;
}

/** A fixed destination on the fresh document; never render another tenant in this one. */
export function setWorkspaceDestination(client: QueryClient, destination: 'billing' | undefined) {
  const binding = bindings.get(client);
  if (binding && destination) binding.destination = destination;
}

/** Other open documents can still have a fresh cache for the cookie that changed. */
export const notifySessionChange = (client: QueryClient): void =>
  bindings.get(client)?.channel?.postMessage('changed');

export const browserSessionChanged = (client: QueryClient): boolean =>
  bindings.get(client)?.changed ?? false;

export function bindNavigation(url: URL): void {
  if (url.origin !== globalThis.location.origin)
    throw new Error('Expected a local navigation URL.');
  if (active?.workspace === undefined) return;
  url.searchParams.set('expected_workspace', active.workspace);
  if (active.userId !== undefined) url.searchParams.set('expected_user', active.userId);
}

/** Private image and download requests use the same document binding as fetch. */
export function workspaceDownloadHref(href: string): string {
  const url = new URL(href);
  bindNavigation(url);
  return url.href;
}

/** Browser reconnects start locally, before the redirect to the provider. */
export function connectionStartHref(kind: string, connectionId: string): string {
  const url = new URL(`/connect/${encodeURIComponent(kind)}/start`, globalThis.location.origin);
  url.searchParams.set('connection', connectionId);
  bindNavigation(url);
  return url.pathname + url.search;
}

/** Only known tenant clients use this; auth/context must still observe drift. */
export async function workspaceFetch(request: Request): Promise<Response> {
  const binding = active;
  // Stop new work immediately. Already submitted writes may have committed,
  // so let them settle under the original screen and session generation.
  if (binding?.changed) throw new DOMException('Your session changed.', 'AbortError');
  const url = new URL(request.url);
  if (url.origin !== globalThis.location.origin)
    throw new Error('Expected a local workspace request.');
  const headers = new Headers(request.headers);
  if (binding?.workspace !== undefined) headers.set('x-ocmgr-workspace', binding.workspace);
  if (binding?.userId !== undefined) headers.set('x-ocmgr-user', binding.userId);
  const response = await globalThis.fetch(
    new Request(request, {
      headers,
      mode: 'same-origin',
      // The SPA is served with Referrer-Policy: no-referrer, which makes a
      // non-cors POST carry Origin: null (Fetch, "append a request `Origin`
      // header"). Better Auth then rebuilds the origin from the request URL,
      // which is http behind a TLS-terminating proxy, and refuses every
      // cookie-bearing auth write. A same-origin policy sends the real Origin
      // and still gives no other origin a referrer.
      referrerPolicy: 'same-origin',
      // A policy change during a challenge can redirect to the local SSO page.
      redirect:
        request.redirect === 'follow' && /^\/auth\/(two-factor|passkey)\//.test(url.pathname)
          ? 'follow'
          : 'error',
      credentials: 'same-origin',
      cache: 'no-store',
    }),
  );
  if (binding?.changed) return response;
  if (binding?.userId !== undefined && (response.status === 401 || response.status === 403)) {
    void binding.client.refetchQueries({ queryKey: SESSION_KEY });
  } else if (response.status === 409 && binding !== undefined) {
    const body = await response
      .clone()
      .json()
      .catch(() => null);
    if (['workspace_changed', 'user_changed'].includes(body?.error?.details?.reason))
      void binding.client.refetchQueries({ queryKey: SESSION_KEY });
  }
  return response;
}
