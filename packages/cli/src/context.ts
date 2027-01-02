/** Process-level wiring: the pool from `DATABASE_URL`, the workspace from a flag or env. */
import { createDb, databasePool, type TenantDb } from '@ocmgr/db';
import type pg from 'pg';
import { WORKSPACE_ENV } from './constants.js';
import { CliError } from './errors.js';
import { DbPoolSize } from './runtime-env.js';

export { WORKSPACE_ENV } from './constants.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_URL;
  if (url === undefined || url === '') {
    throw new CliError(
      'CONFIG',
      'DATABASE_URL is not set',
      'Export DATABASE_URL=postgres://user:pass@host:5432/db (a Postgres 17 database).',
    );
  }
  return url;
}

export interface Handles {
  pool: pg.Pool;
  db: TenantDb;
  close(): Promise<void>;
}

/**
 * Default for CLI and standalone workers; served APIs default to ten. The
 * environment can override either, so job concurrency must account for the
 * configured pool rather than assuming every process has four connections.
 *
 * A tenant job handler must never acquire a second connection while holding
 * its transaction: enough nested jobs exhaust a pool of any size. Everything
 * the handler needs must use the transaction it was given.
 * Embedded workers share the API's pool with HTTP requests.
 */
export const POOL_MAX = 4;
/**
 * A standalone worker's default. It runs dozens of job slots (`ingest.inbound`
 * alone takes eight), so the CLI's four connections would leave jobs waiting
 * for a pool slot even when Postgres has spare capacity.
 */
export const WORKER_POOL_MAX = 16;

/**
 * What a served process asks of its Postgres sessions. A client that dies inside
 * a transaction leaves a backend holding its locks until the server notices, and
 * the kernel's default is two hours; an orphaned holder of the vault's workspace
 * lock could stall every credential read that long. Keepalives find a vanished peer
 * in about two minutes and the idle limit covers a live client stuck between
 * statements. The limit is per wait, not per transaction, and is well above the
 * longest network call a transaction may make (a 15-second OAuth refresh).
 * Session-level advisory locks are outside a transaction, so only keepalives apply.
 */
export const SERVED_SESSION = {
  idle_in_transaction_session_timeout: 300_000,
  options: '-c tcp_keepalives_idle=60 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=6',
} as const;

export function openHandles(
  env: NodeJS.ProcessEnv = process.env,
  purpose: 'cli' | 'api' | 'worker' = 'cli',
): Handles {
  const size = DbPoolSize.safeParse(
    env.OCMGR_DB_POOL_SIZE ||
      (purpose === 'api' ? 10 : purpose === 'worker' ? WORKER_POOL_MAX : POOL_MAX),
  );
  if (!size.success) {
    throw new CliError('CONFIG', 'OCMGR_DB_POOL_SIZE must be an integer of at least 2');
  }
  const pool = databasePool({
    connectionString: databaseUrl(env),
    max: size.data,
    // Bound both waiting for a free slot and a new connection’s startup handshake.
    // A restarted or unreachable database must not strand requests/jobs indefinitely.
    connectionTimeoutMillis: 5_000,
    application_name: `ocmgr-${purpose}`,
    ...(purpose === 'cli' ? {} : SERVED_SESSION),
  });
  return { pool, db: createDb(pool), close: () => pool.end() };
}

export function requireWorkspace(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const id = flag ?? env[WORKSPACE_ENV];
  if (id === undefined || id === '') {
    throw new CliError(
      'USAGE',
      'no workspace given',
      `Pass --workspace <id> or export ${WORKSPACE_ENV}=<id> (create one with \`ocmgr workspace create --name ...\`).`,
    );
  }
  if (!UUID_RE.test(id)) {
    throw new CliError('USAGE', `workspace id must be a uuid, got ${id}`);
  }
  // Canonical, as Postgres prints it. The tenant cast accepts either case, but
  // the id also leaves the database as a string — the Outpost tenant a
  // destination is created under, among others — and an uppercase one there
  // is a different tenant from the one the worker publishes to.
  return id.toLowerCase();
}

/**
 * An id argument that the engine casts to `uuid`. Anything else is the
 * caller's typo, and without this it reaches Postgres as a cast error and
 * exits as DATABASE (4) rather than USAGE (2) — the check `z.uuid()` makes on
 * the same input over MCP and REST.
 */
export function requireUuid(id: string, what: string, hint?: string): string {
  if (!UUID_RE.test(id)) throw new CliError('USAGE', `${what} must be a uuid, got ${id}`, hint);
  return id;
}

export function parseJsonFlag(
  raw: string | undefined,
  what: string,
  reviver?: Parameters<typeof JSON.parse>[1],
): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw, reviver);
  } catch (err) {
    throw new CliError(
      'USAGE',
      `${what} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
