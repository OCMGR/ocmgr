/**
 * A pool transaction that always gives its client back. `inTransaction` is
 * internal to this package, and deliberately not re-exported from `index.ts`:
 * it runs as the pool's login role on *our* schema, so the only callers are the
 * tenant handle (which sets a role first) and the system handle (which is
 * import-restricted). `poolTransaction` is the one export, for a handle that
 * brings its own pool and its own schema (Better Auth's, in `packages/auth`),
 * and so reaches nothing through it that its pool did not already reach.
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import type { Pool, PoolClient } from 'pg';
import { hasCommitHooks, withCommitHooks } from './commit-hooks.js';
import { currentDatabaseDeadline, DatabaseDeadlineError } from './deadline.js';
import { fenceTransaction } from './fence-telemetry.js';
import * as schema from './schema/index.js';

type Schema = typeof schema;
/** The transaction drizzle hands a callback on a client. */
export type ClientTx = Parameters<Parameters<NodePgDatabase<Schema>['transaction']>[0]>[0];

const onClients = new WeakMap<PoolClient, NodePgDatabase<Schema>>();
function onClient(client: PoolClient): NodePgDatabase<Schema> {
  let db = onClients.get(client);
  if (db === undefined) {
    db = drizzle(client, { schema });
    onClients.set(client, db);
  }
  return db;
}

/**
 * One transaction on a client of our own checking out, returned in every case.
 *
 * Not `drizzle(pool).transaction()`, which sends `begin` *before* the
 * try/finally that releases its client: a `begin` that fails — the first
 * statement on a connection the server ended a moment earlier, which is what
 * a transaction opened just after a Postgres restart can meet — would keep
 * its client checked out for good. Each failure would cost a pool slot for
 * the life of the process, until every checkout waits for ever.
 *
 * The client goes back for reuse only when the transaction committed, or when
 * the error is the callback's own and its rollback worked. A failed `begin`,
 * `commit` or `rollback` leaves the session in a state nobody knows, so it is
 * destroyed instead.
 *
 * With `leased`, the transaction runs on that client, which its holder
 * releases (a tone lease).
 */
export async function inTransaction<T>(
  pool: Pool,
  leased: PoolClient | undefined,
  fn: (tx: ClientTx) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  return withCommitHooks(fn, (body) => runTransaction(pool, leased, body, config));
}

async function runTransaction<T>(
  pool: Pool,
  leased: PoolClient | undefined,
  fn: (tx: ClientTx) => Promise<T>,
  config?: PgTransactionConfig,
): Promise<T> {
  const begin = async (client: PoolClient, body: typeof fn) => {
    // Drizzle discards the COMMIT result. PostgreSQL can acknowledge it with
    // ROLLBACK after a caught statement error. Check the actual command tag
    // only for transactions with hooks, without another query or round trip.
    let observed = false;
    let committed = false;
    const completed = ({ text }: { text: string }) => {
      committed = text === 'COMMIT';
    };
    try {
      const result = await onClient(client).transaction(async (tx) => {
        const value = await body(tx);
        if (hasCommitHooks(tx)) {
          observed = true;
          client.connection.once('commandComplete', completed);
        }
        return value;
      }, config);
      if (observed && !committed) throw new Error('Database transaction aborted before commit');
      return result;
    } finally {
      if (observed) client.connection.off('commandComplete', completed);
    }
  };
  const deadline = currentDatabaseDeadline();
  if (deadline) {
    // Intake never borrows a long-lived lease: destroying it would also end
    // another operation's session. Fail closed if a caller tries to do so.
    if (leased) throw new DatabaseDeadlineError();
    return deadlineTransaction(pool, begin, fn);
  }
  return fenceTransaction(() => {
    if (leased !== undefined) return begin(leased, fn);
    return checkedOut(pool, begin, fn);
  });
}

/** Checkout and the entire transaction share a timer. On expiry destroy the
 * checked-out session BEFORE rejecting; no live commit is returned to the pool.
 * pg has no public per-checkout cancellation API: a late checkout is discarded
 * without BEGIN. Its pool-level connection timeout remains the cleanup bound. */
async function deadlineTransaction<T, Tx>(
  pool: Pool,
  begin: (client: PoolClient, body: (tx: Tx) => Promise<T>) => Promise<T>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const deadline = currentDatabaseDeadline();
  if (!deadline || deadline.remainingMs() < 1 || deadline.signal?.aborted)
    throw new DatabaseDeadlineError();
  let client: PoolClient | undefined;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  const timeout = new Promise<never>((_resolve, reject) => {
    abort = () => {
      expired = true;
      client?.connection.stream.destroy();
      client?.release(true);
      client = undefined;
      reject(new DatabaseDeadlineError());
    };
    timer = setTimeout(abort, deadline.remainingMs());
    deadline.signal?.addEventListener('abort', abort, { once: true });
  });
  const work = async () => {
    const acquired = await pool.connect();
    if (expired || deadline.remainingMs() < 1 || deadline.signal?.aborted) {
      acquired.release(true);
      throw new DatabaseDeadlineError();
    }
    client = acquired;
    let own: { error: unknown } | undefined;
    let clean = false;
    try {
      const result = await fenceTransaction(() =>
        begin(acquired, async (tx) => {
          try {
            return await fn(tx);
          } catch (error) {
            own = { error };
            throw error;
          }
        }),
      );
      clean = true;
      return result;
    } catch (error) {
      clean = own !== undefined && own.error === error;
      throw error;
    } finally {
      client?.release(!clean);
      client = undefined;
    }
  };
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
    deadline.signal?.removeEventListener('abort', abort);
  }
}

/**
 * `drizzle(pool, { schema }).transaction`, without the leak `inTransaction`
 * describes: assign it over a handle's own `transaction`. For a pool that is
 * not ours to wrap in a tenant or system handle — `packages/auth`'s, five
 * connections as `ocmgr_auth`. Each failed `begin` must release its slot even
 * when the server has ended the session.
 */
export function poolTransaction<S extends Record<string, unknown>>(
  pool: Pool,
  schema: S,
): NodePgDatabase<S>['transaction'] {
  const handles = new WeakMap<PoolClient, NodePgDatabase<S>>();
  const on = (client: PoolClient): NodePgDatabase<S> => {
    let db = handles.get(client);
    if (db === undefined) {
      db = drizzle(client, { schema });
      handles.set(client, db);
    }
    return db;
  };
  type Tx = Parameters<Parameters<NodePgDatabase<S>['transaction']>[0]>[0];
  return (<T>(fn: (tx: Tx) => Promise<T>, config?: PgTransactionConfig) =>
    checkedOut<T, Tx>(
      pool,
      (client, body) => on(client).transaction(body, config),
      fn,
    )) as NodePgDatabase<S>['transaction'];
}

async function checkedOut<T, Tx>(
  pool: Pool,
  begin: (client: PoolClient, body: (tx: Tx) => Promise<T>) => Promise<T>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (currentDatabaseDeadline()) return deadlineTransaction(pool, begin, fn);
  const client = await pool.connect();
  let own: { error: unknown } | undefined;
  let clean = false;
  try {
    const result = await begin(client, async (tx) => {
      try {
        return await fn(tx);
      } catch (error) {
        own = { error };
        throw error;
      }
    });
    clean = true;
    return result;
  } catch (error) {
    clean = own !== undefined && own.error === error;
    throw error;
  } finally {
    client.release(!clean);
  }
}
