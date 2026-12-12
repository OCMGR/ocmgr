import type { Context, MiddlewareHandler } from 'hono';
import { forbidden } from './errors.js';
import type { ApiEnv } from './principal.js';

/** Hono also dispatches HEAD to GET; a probe must not spend OAuth state or credentials. */
export const requireConnectGet: MiddlewareHandler<ApiEnv> = async (c, next) => {
  if (c.req.method !== 'GET') {
    c.header('allow', 'GET');
    return c.body(null, 405);
  }
  await next();
};

/**
 * Browser starts only; provider callbacks authenticate with session-bound state
 * instead.
 *
 * Stricter than `crossSiteWrite` in one place on purpose: the opaque
 * `Origin: null` is refused here rather than deferred to Fetch Metadata. It can
 * be, because nothing that legitimately reaches this guard sends one — the
 * `/connect` pages send `Referrer-Policy: same-origin`, so the form they render
 * posts back with this origin named, and the rest is a GET navigation with no
 * `Origin` at all. Every attempt is a single-use state bound to the session
 * besides.
 */
export function assertConnectStart(c: Context<ApiEnv>, publicUrl: string): void {
  const site = c.req.header('sec-fetch-site');
  if (site === 'cross-site' || site === 'same-site')
    throw forbidden('Start this connection from Settings → Sources.');
  const origin = c.req.header('origin');
  if (origin && origin !== new URL(publicUrl).origin)
    throw forbidden('Start this connection from Settings → Sources.');
}
