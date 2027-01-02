/**
 * `ocmgr serve`: the app on a Node HTTP server.
 *
 * The process owns three things the app does not — the pool, the limiter's
 * periodic sweep, and shutting both down — so that `createApp` stays a pure
 * function of its dependencies and a test can drive it with `app.request()`
 * without a socket anywhere.
 */

import { serve } from '@hono/node-server';
import { createDb, databasePool } from '@ocmgr/db';
import type pg from 'pg';
import { type AppOptions, createApp } from './app.js';
import { apiPoolSize, RateLimiter } from './rate-limit.js';
import type { ServerDeps } from './types.js';

export interface ServeOptions extends Omit<AppOptions, 'db'> {
  db?: ServerDeps['db'];
  /** Used when `db` is not supplied. */
  databaseUrl?: string;
  port?: number;
  hostname?: string;
  /** Progress on stderr; the CLI passes its own. */
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

const SWEEP_INTERVAL_MS = 60_000;
export const HTTP_REQUEST_TIMEOUT_MS = 120_000;
export const HTTP_HEADERS_TIMEOUT_MS = 15_000;
/**
 * Longer than Caddy's default upstream idle timeout of 120 seconds.
 * With Node's default of 5 seconds this side closes first, and a request the
 * proxy sends at that moment fails with a 502 it cannot safely retry when it is
 * a POST, such as a webhook.
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 135_000;
const IDLE_CLOSE_INTERVAL_MS = 100;

export async function startServer(options: ServeOptions): Promise<RunningServer> {
  const pool =
    options.db === undefined
      ? databasePool({
          connectionString: options.databaseUrl,
          max: apiPoolSize(),
          connectionTimeoutMillis: 5_000,
        })
      : undefined;
  let server: ReturnType<typeof serve> | undefined;
  let sweep: ReturnType<typeof setInterval> | undefined;
  const close = async () => {
    clearInterval(sweep);
    try {
      if (server !== undefined) {
        const closing = server;
        // `close` drops the connections idle now. One still answering goes idle
        // afterwards and would hold the drain for the whole keep-alive timeout.
        const idle = setInterval(() => {
          if ('closeIdleConnections' in closing) closing.closeIdleConnections();
        }, IDLE_CLOSE_INTERVAL_MS);
        try {
          await new Promise<void>((resolve, reject) =>
            closing.close((err) => (err === undefined || err === null ? resolve() : reject(err))),
          );
        } finally {
          clearInterval(idle);
        }
      }
    } finally {
      await pool?.end();
    }
  };
  try {
    const db = options.db ?? createDb(pool as pg.Pool);
    const limiter = options.limiter ?? new RateLimiter(options.rateLimit);
    const app = createApp({ ...options, db, limiter });
    // Loopback unless the caller says otherwise. `ocmgr serve` and the
    // compose file both pass `--host 0.0.0.0` explicitly because they mean to be
    // reachable; a program that embeds `startServer` and says nothing gets a
    // socket its own machine can reach and the network cannot.
    const hostname = options.hostname ?? '127.0.0.1';

    server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      try {
        const s = serve(
          {
            fetch: app.fetch,
            port: options.port ?? 3000,
            hostname,
            serverOptions: {
              requestTimeout: HTTP_REQUEST_TIMEOUT_MS,
              headersTimeout: HTTP_HEADERS_TIMEOUT_MS,
              keepAliveTimeout: HTTP_KEEP_ALIVE_TIMEOUT_MS,
            },
          },
          () => {
            s.off('error', reject);
            resolve(s);
          },
        );
        s.once('error', reject);
      } catch (err) {
        reject(err);
      }
    });
    const address = server.address();
    const port =
      typeof address === 'object' && address !== null ? address.port : (options.port ?? 3000);

    // A bucket that has refilled is indistinguishable from a key never seen, so
    // sweeping is pure memory hygiene. Unref'd: it must never be the reason the
    // process stays alive.
    sweep = setInterval(() => limiter.sweep(), SWEEP_INTERVAL_MS);
    sweep.unref();

    options.log?.(`ocmgr api listening on http://${hostname}:${port}`);
    return {
      port,
      url: `http://${hostname === '0.0.0.0' ? '127.0.0.1' : hostname}:${port}`,
      close,
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
