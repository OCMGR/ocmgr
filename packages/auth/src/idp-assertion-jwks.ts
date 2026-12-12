import { createLocalJWKSet, errors, type JSONWebKeySet, type JWTHeaderParameters } from 'jose';
import { oidcTransport } from './sso.js';

const CACHE_SIZE = 64;
const CACHE_TTL_MS = 5 * 60_000;
const REFRESH_COOLDOWN_MS = 30_000;
type LocalKeys = ReturnType<typeof createLocalJWKSet>;
interface Entry {
  keys?: LocalKeys;
  loadedAt: number;
  attemptedAt: number;
  refreshedAt: number;
  pending?: Promise<void>;
}

/** Bounded, process-local cache of pinned URIs. Never follows JWT jku/x5u.
 * One coalesced rotation refresh on unknown kid, then a 30s cooldown, including
 * failed fetches. Use one instance per validator, not one per HTTP request.
 */
export function idpJwksCache(fetcher: typeof fetch = oidcTransport(), now = Date.now) {
  const cache = new Map<string, Entry>();
  function entry(uri: string): Entry {
    const found = cache.get(uri);
    if (found) {
      cache.delete(uri);
      cache.set(uri, found);
      return found;
    }
    if (cache.size >= CACHE_SIZE) {
      const evict = [...cache].find(([, value]) => !value.pending);
      if (!evict) throw new Error('JWKS cache busy');
      cache.delete(evict[0]);
    }
    const value: Entry = { loadedAt: -Infinity, attemptedAt: -Infinity, refreshedAt: -Infinity };
    cache.set(uri, value);
    return value;
  }
  async function load(uri: string, value: Entry) {
    if (value.pending) return value.pending;
    value.attemptedAt = now();
    const pending = (async () => {
      const response = await fetcher(uri);
      if (!response.ok) throw new Error('JWKS unavailable');
      const keys = createLocalJWKSet((await response.json()) as JSONWebKeySet);
      value.keys = keys;
      value.loadedAt = now();
    })();
    value.pending = pending;
    try {
      await pending;
    } finally {
      delete value.pending;
    }
  }
  return async (uri: string, header: JWTHeaderParameters) => {
    const value = entry(uri);
    if (!value.keys || now() - value.loadedAt >= CACHE_TTL_MS) {
      if (value.pending) await value.pending;
      else {
        if (now() - value.attemptedAt < REFRESH_COOLDOWN_MS)
          throw new Error('JWKS fetch cooling down');
        await load(uri, value);
      }
    }
    const keys = value.keys;
    try {
      return await keys?.(header);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey) || typeof header.kid !== 'string')
        throw error;
      // A concurrent request may already have fetched the rotated key set.
      if (value.keys !== keys) return await value.keys?.(header);
      // Otherwise coalesce its in-flight refresh.
      if (value.pending) await value.pending;
      else {
        if (now() - value.refreshedAt < REFRESH_COOLDOWN_MS) throw error;
        value.refreshedAt = now();
        await load(uri, value);
      }
      return await value.keys?.(header);
    }
  };
}
