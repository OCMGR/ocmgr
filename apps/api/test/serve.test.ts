/**
 * The server lifecycle test binds a real socket.
 *
 * `app.request()` drives the app but does not exercise the server lifecycle.
 * This proves the last few inches: a port really opens, `fetch` from outside
 * really reaches the router, and `close()` really lets the process exit — the
 * three things that only fail when there is a real server.
 */
import { createApiKey } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';
import { startServer } from '../src/server.js';
import { databaseUrl } from './harness.js';

const nativeRequest = globalThis.Request;

describe.skipIf(databaseUrl() === null)('ocmgr serve', () => {
  let t: TestDatabase;
  let server: Awaited<ReturnType<typeof startServer>>;
  let token: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system, `serve-${Date.now()}`);
    const key = await t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name: 'serve', scopes: ['read'], createdBy: { type: 'user' } }),
    );
    token = key.token;
    // Port 0: the OS picks a free one, so a parallel suite cannot collide.
    server = await startServer({ db: t.db, port: 0, hostname: '127.0.0.1' });
  });
  afterAll(async () => {
    await server?.close();
    await t?.close();
  });

  it("keeps Hono's Request global, which the auth mount's rebuilt requests need", () => {
    // `/auth/*` and the consent form rebuild `c.req.raw` with a bounded body.
    // With overrideGlobalObjects: false the native constructor throws on Hono's
    // request object, preventing OAuth token refresh.
    expect(globalThis.Request).not.toBe(nativeRequest);
  });

  it('answers /healthz over a real socket', async () => {
    const res = await fetch(`${server.url}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', database: 'ok' });
  });

  it('serves the OpenAPI document', async () => {
    const res = await fetch(`${server.url}/openapi.json`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { info: { title: string } }).info.title).toBe('Datum');
  });

  it('authenticates a real API key over the wire', async () => {
    const anonymous = await fetch(`${server.url}/v1/members`);
    expect(anonymous.status).toBe(401);
    const authenticated = await fetch(`${server.url}/v1/members`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(authenticated.status).toBe(200);
    expect(await authenticated.json()).toMatchObject({ members: [], total: 0 });
  });

  it('reports the port it actually bound', () => {
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toContain(String(server.port));
  });
});
