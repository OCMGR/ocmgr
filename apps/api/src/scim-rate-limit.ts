import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './principal.js';
import { anonymousBucket, RateLimiter } from './rate-limit.js';
import { clientIp } from './trusted-proxy.js';

const KNOWN_TOKEN_TTL_MS = 5 * 60_000;
const MAX_KNOWN_TOKENS = 10_000;

/** Only the HTTP edge knows the trusted client address. Never forward it to SCIM. */
export function scimAnonymousThrottle(clock?: () => number): MiddlewareHandler<ApiEnv> {
  const elapsed = clock ?? (() => performance.now());
  const failures = new RateLimiter({ limit: 60, intervalSeconds: 60 }, clock);
  // Fingerprints grant admission to verification, never authentication. Every
  // admitted request still checks the database for expiry/revocation. A new or
  // evicted token behind an exhausted address must wait for retry-after.
  const knownTokens = new Map<string, number>();
  return async (c, next) => {
    if (c.req.path !== '/auth/scim/v2' && !c.req.path.startsWith('/auth/scim/v2/')) return next();
    const key = anonymousBucket(clientIp(c));
    const token = /^Bearer (.+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    const fingerprint = token ? createHash('sha256').update(token).digest('hex') : null;
    const known = fingerprint !== null && (knownTokens.get(fingerprint) ?? 0) > elapsed();
    if (!known && fingerprint !== null) knownTokens.delete(fingerprint);
    // Reserve before any lookup, including concurrent attempts; refund unless
    // authentication failed. Successful requests never spend the failure budget.
    if (!known) {
      const verdict = failures.take(key);
      if (!verdict.allowed)
        return c.newResponse(
          JSON.stringify({
            schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
            status: '429',
            detail: 'Too many failed authentication attempts. Retry later.',
          }),
          429,
          {
            'content-type': 'application/scim+json',
            'cache-control': 'private, no-store',
            'retry-after': String(Math.max(1, Math.ceil(verdict.waitMs / 1000))),
          },
        );
    }
    try {
      await next();
    } catch (error) {
      if (!known) failures.refund(key);
      throw error;
    }
    if (c.res.status === 401) {
      if (fingerprint !== null) knownTokens.delete(fingerprint);
      if (known) failures.take(key);
    } else {
      if (!known) failures.refund(key);
      // Only a successful protocol response establishes a known credential;
      // database errors and body-validation failures cannot populate this map.
      if (c.res.ok && fingerprint !== null) {
        knownTokens.delete(fingerprint);
        knownTokens.set(fingerprint, elapsed() + KNOWN_TOKEN_TTL_MS);
        if (knownTokens.size > MAX_KNOWN_TOKENS) {
          const oldest = knownTokens.keys().next().value;
          if (oldest !== undefined) knownTokens.delete(oldest);
        }
      }
    }
  };
}
