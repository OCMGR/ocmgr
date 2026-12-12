import { performance } from 'node:perf_hooks';
import type { Pool, PoolClient } from 'pg';

export const POOL_FAILOVER_COOLDOWN_MS = 5_000;
export const POOL_FAILOVER_PROBE_TIMEOUT_MS = 250;

/** Retry candidates, including ambiguous 25006 errors. Pool eviction additionally
 * verifies server read-only state. Drizzle and publish batches can wrap errors.
 */
export function isDatabaseFailoverError(error: unknown): boolean {
  return hasFailoverError(error, true);
}

function hasFailoverError(error: unknown, includeReadOnly: boolean): boolean {
  if (error === null || typeof error !== 'object') return false;
  const seen = new Set<object>();
  const pending: unknown[] = [error];
  while (pending.length && seen.size < 64) {
    const next = pending.pop();
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    const { code, message, cause } = next as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      (typeof code === 'string' &&
        (/^08[A-Z0-9]{3}$/.test(code) ||
          ['57P01', '57P02', '57P03', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(
            code,
          ) ||
          (includeReadOnly && code === '25006'))) ||
      (typeof message === 'string' && /^Connection terminated(?: unexpectedly)?$/i.test(message))
    )
      return true;
    pending.push(cause);
    if (next instanceof AggregateError) pending.push(...next.errors.slice(0, 64));
  }
  return false;
}

/* pg-pool has no public idle-only eviction API. Keep the pinned compatibility
 * seam here: _remove synchronously unlinks the idle item, clears its timeout
 * and ends it; _expired retires a borrowed client only when it is released.
 * _release holds a returned client out of circulation during a read-only probe.
 * The unit test uses a real pg.Pool with fake wire clients to pin this contract.
 */
type RecoverablePool = Pool & {
  _idle: { client: PoolClient }[];
  _clients: PoolClient[];
  _expired: WeakSet<PoolClient>;
  _remove(client: PoolClient): void;
  _pulseQueue(): void;
  _release(client: PoolClient, idleListener: (error: Error) => void, error?: Error | boolean): void;
};
type ProbeClient = PoolClient & { readyForQuery: boolean; _queryable: boolean; _ending: boolean };
const installed = new WeakSet<Pool>();
type Query = (...args: unknown[]) => unknown;

/** Observe socket errors AND SQL errors (25006 does not emit a client error).
 * Never replay a query: a lost COMMIT response has an ambiguous outcome.
 */
export function installPoolFailoverRecovery(pool: Pool): void {
  if (installed.has(pool)) return;
  installed.add(pool);
  const internal = pool as RecoverablePool;
  let lastDrain = Number.NEGATIVE_INFINITY;
  const suspectReadOnly = new WeakSet<PoolClient>();
  const originals = new WeakMap<PoolClient, Query>();
  const drain = (client?: PoolClient) => {
    if (client) internal._expired.add(client);
    const now = performance.now();
    if (pool.ending || now - lastDrain < POOL_FAILOVER_COOLDOWN_MS) return;
    lastDrain = now;
    for (const item of [...internal._idle]) {
      // No await between membership check and removal; a checkout cannot race.
      if (internal._idle.includes(item)) internal._remove(item.client);
    }
    internal._pulseQueue();
  };
  const failed = (error: unknown, client?: PoolClient) => {
    if (hasFailoverError(error, false)) drain(client);
    else if (client && hasFailoverError(error, true)) suspectReadOnly.add(client);
  };

  const release = internal._release;
  internal._release = function (client, idleListener, error) {
    const c = client as ProbeClient;
    const original = originals.get(client);
    if (
      !suspectReadOnly.delete(client) ||
      !original ||
      pool.ending ||
      !c._queryable ||
      c._ending ||
      internal._expired.has(client)
    ) {
      release.call(this, client, idleListener, error);
      return;
    }

    // The borrower has finished. Keep its client checked out while probing;
    // neither another checkout nor pool shutdown can race the probe. Do not
    // await it on the caller's error/release path, or issue our own ROLLBACK.
    let finished = false;
    const finish = (discard = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      client.removeListener('drain', probe);
      if (discard) c._queryable = false; // Force-close even a stalled pipeline.
      release.call(this, client, idleListener, discard || error);
    };
    const timer = setTimeout(() => finish(true), POOL_FAILOVER_PROBE_TIMEOUT_MS);
    timer.unref();
    const probe = () => {
      if (finished) return;
      if (!c._queryable || c._ending) return finish();
      // An error callback can run before ReadyForQuery. Wait for the protocol,
      // then require Idle: T/E may still carry analyst SET LOCAL defaults.
      if (!c.readyForQuery) {
        client.once('drain', probe);
        return;
      }
      if (client.getTransactionStatus() !== 'I') return finish();
      try {
        original.call(
          client,
          "select pg_catalog.pg_is_in_recovery() as in_recovery, pg_catalog.current_setting('default_transaction_read_only') as default_read_only",
          (
            probeError: unknown,
            result?: { rows: { in_recovery: boolean; default_read_only: string }[] },
          ) => {
            if (finished) return;
            if (!probeError) {
              const row = result?.rows[0];
              if (row?.in_recovery === true || row?.default_read_only === 'on') drain(client);
            }
            // An unsuccessful probe is not evidence against sibling sessions.
            finish(Boolean(probeError));
          },
        );
      } catch {
        finish(true);
      }
    };
    queueMicrotask(probe);
  };
  const wrapped = new WeakSet<PoolClient>();
  const observe = (client: PoolClient) => {
    if (wrapped.has(client)) return;
    wrapped.add(client);
    client.on('error', (error) => {
      // The pool's idle listener removes this client before emitting its own
      // error. Let that happen first, rather than ending the same client twice.
      if (!internal._idle.some((item) => item.client === client)) failed(error, client);
    });
    // Compose with an existing own query wrapper (prepared statements, test
    // spies). Otherwise resolve the prototype on every call, so instrumentation
    // installed after connect sees borrower queries and probes alike.
    const own = Object.hasOwn(client, 'query') ? (client.query as unknown as Query) : undefined;
    const original: Query = function (this: unknown, ...args) {
      return (own ?? (Object.getPrototypeOf(client) as { query: Query }).query).apply(this, args);
    };
    originals.set(client, original);
    const query: Query = function (this: unknown, ...args) {
      // Cursors/streams keep their own event contract.
      if (typeof (args[0] as { submit?: unknown } | undefined)?.submit === 'function')
        return original.apply(this, args);
      const config = args[0] as { callback?: unknown } | undefined;
      const last = args.at(-1);
      const callback = typeof last === 'function' ? last : config?.callback;
      if (typeof callback === 'function') {
        const observed = function (this: unknown, ...result: unknown[]) {
          failed(result[0], client);
          return Reflect.apply(callback, this, result);
        };
        if (typeof last === 'function') args[args.length - 1] = observed;
        else args[0] = { ...config, callback: observed };
      }
      try {
        const result = original.apply(this, args);
        if (typeof (result as { then?: unknown } | undefined)?.then !== 'function') return result;
        return (result as Promise<unknown>).catch((error: unknown) => {
          failed(error, client);
          throw error;
        });
      } catch (error) {
        failed(error, client);
        throw error;
      }
    };
    client.query = query as PoolClient['query'];
  };
  pool.on('error', failed);
  pool.on('connect', observe);
  for (const client of internal._clients) observe(client);
}
