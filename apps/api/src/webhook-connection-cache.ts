import { toApiError } from './errors.js';

const DEFAULT_TTL_MS = 30_000;
const MAX_ENTRIES = 1_000;
interface Entry {
  value: unknown;
  expiresAt: number;
}
// One cache per API server, shared by both receivers. Scoping to its dependencies
// also prevents a second server/database in the process from sharing secrets.
const caches = new WeakMap<object, { ttl: number; entries: Map<string, Entry> }>();

/** Cache only positive verifier inputs. Authorization still belongs to the receipt fence.
 * Keys include the receiver kind: a piece URL must never reuse a generic verifier.
 * Values contain decrypted credentials; never include them in errors or logs.
 */
export async function withCachedWebhookConnection<T, R>(
  owner: object,
  key: string,
  load: () => Promise<T>,
  receive: (value: T) => Promise<R>,
): Promise<R> {
  let cache = caches.get(owner);
  if (!cache) {
    const configured = Number(process.env.OCMGR_WEBHOOK_CONNECTION_CACHE_MS || DEFAULT_TTL_MS);
    cache = {
      ttl: Number.isSafeInteger(configured) && configured >= 0 ? configured : DEFAULT_TTL_MS,
      entries: new Map(),
    };
    caches.set(owner, cache);
  }
  const { entries, ttl } = cache;
  let cached = entries.get(key);
  if (cached && cached.expiresAt <= Date.now()) {
    entries.delete(key);
    cached = undefined;
  }
  if (cached) {
    // Touch LRU order without renewing the lifetime of credentials.
    entries.delete(key);
    entries.set(key, cached);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      // The key's receiver owns its loader and value type on both paths.
      const value = cached ? (cached.value as T) : await load();
      if (!cached && ttl > 0) {
        entries.delete(key);
        entries.set(key, { value, expiresAt: Date.now() + ttl });
        while (entries.size > MAX_ENTRIES) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
      }
      return await receive(value);
    } catch (error) {
      entries.delete(key);
      const code = toApiError(error).code;
      if (!cached || attempt !== 0 || !['CONFLICT', 'NOT_FOUND', 'UNAUTHENTICATED'].includes(code))
        throw error;
      // A cached fence conflict must be invisible to the sender. Also reload
      // on verification failure: the sender may already hold the rotated key.
      // A fresh failure is final; no body read, admission charge or unbounded retry.
      cached = undefined;
    }
  }
}
