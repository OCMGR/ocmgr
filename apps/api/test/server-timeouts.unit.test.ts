import { createServer, type Server, type ServerOptions } from 'node:http';
import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  startServer,
} from '../src/server.js';

let http: Server;
vi.mock('@hono/node-server', () => ({
  serve: (options: { serverOptions?: ServerOptions }, ready: () => void) => {
    http = createServer(options.serverOptions ?? {}, () => {});
    queueMicrotask(ready);
    return { once() {}, off() {}, address: () => null, close: (done: () => void) => done() };
  },
}));
vi.mock('../src/app.js', () => ({ createApp: () => ({ fetch: () => new Response('ok') }) }));

it('configures bounded request and header timeouts while retaining upload time', async () => {
  const running = await startServer({ db: {} as TenantDb, port: 0 });
  try {
    expect(http.requestTimeout).toBe(HTTP_REQUEST_TIMEOUT_MS);
    expect(http.headersTimeout).toBe(HTTP_HEADERS_TIMEOUT_MS);
    expect(http.requestTimeout).toBe(120_000);
    expect(http.headersTimeout).toBe(15_000);
    // A proxy in front keeps idle connections for 60 seconds. This side must
    // not be the one that closes first.
    expect(http.keepAliveTimeout).toBe(HTTP_KEEP_ALIVE_TIMEOUT_MS);
    expect(http.keepAliveTimeout).toBeGreaterThan(60_000);
  } finally {
    await running.close();
  }
});
