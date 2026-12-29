import type { TenantDb } from '@ocmgr/db';
import * as mcp from '@ocmgr/mcp';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl } from '../../../packages/auth/test/harness.js';
import { type Ids, sweepTools, Z } from '../../../packages/mcp/test/tool-sweep-fixture.js';
import {
  accessFixture,
  flags,
  previewFlags,
  sweptTools,
  watchTables,
  writeInputs,
} from '../../../packages/mcp/test/write-safety.js';
import { toApiError } from '../src/errors.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';
import { type BoundRoute, boundRoutes, openApiPath } from '../src/v1/bindings.js';
import { v1Router } from '../src/v1/router.js';

const routes = boundRoutes().filter((r) => sweptTools.some((tool) => tool.name === r.tool));
// In a whole-body binding these keys belong to the submitted data.
const content = ['add_identity_fragment.fragment', 'push_source_data.payload'];

function router(
  db: TenantDb,
  workspaceId: string,
  userId = 'sweep-test',
  auth?: AuthHarness['auth'],
) {
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      kind: 'session',
      workspaceId,
      scopes: ['admin'],
      userId,
      email: 'owner@sweep.test',
      name: 'Owner',
      role: 'owner',
    });
    await next();
  });
  app.onError((error, c) => {
    const api = toApiError(error);
    return c.json(api.body, api.status);
  });
  app.route('/v1', v1Router({ db, ...(auth ? { auth } : {}), limiter: new RateLimiter() }));
  return app;
}

function request(r: BoundRoute, input: Record<string, unknown>, query = '', bodyFlag?: string) {
  const body = { ...input };
  // Use the public suffix on /review/{id}:decide, even though Hono captures the whole segment.
  const template = r.honoPath && !r.provides?.length ? r.honoPath : openApiPath(r.path);
  const path = template.replace(/\{(\w+)\}/g, (_, param: string) => {
    const key = param in input ? param : r.provides?.find((k) => k in input);
    if (!key) throw new Error(`${r.route} missing ${param}`);
    return encodeURIComponent(String(input[key]));
  });
  for (const key of r.provides ?? []) delete body[key];
  if (bodyFlag) body[bodyFlag] = true;
  const url = new URL(`http://localhost/v1${path}${query}`);
  if (r.method === 'GET') {
    for (const [key, value] of Object.entries(body))
      url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    return new Request(url, {
      headers: { 'sec-fetch-site': 'same-origin', 'x-ocmgr-evaluation-intent': 'evaluate' },
    });
  }
  return new Request(url, {
    method: r.method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(r.bodyKey ? body[r.bodyKey] : body),
  });
}

async function sweepRoutes(
  app: Hono<ApiEnv>,
  inputs: ReturnType<typeof writeInputs>,
  changed?: () => Promise<string[]>,
  owner = app,
) {
  const invoke = vi.spyOn(mcp, 'invokeTool');
  // Exercise parsing and dispatch without a database too. With one, only controls stop here.
  if (!changed) invoke.mockResolvedValue({});
  try {
    for (const r of routes) {
      const target = r.tool === 'reconnect_agent' ? owner : app;
      const input = inputs[r.tool] ?? {};
      invoke.mockClear().mockResolvedValueOnce({});
      const control = await target.fetch(request(r, input));
      expect(invoke.mock.calls[0]?.[0].name, `${r.route} ${await control.text()}`).toBe(r.tool);
      // GET has no body semantics. Whole-body bindings treat flags there as content.
      const locations = r.method === 'GET' || r.bodyKey ? ['query'] : ['query', 'body'];
      for (const flag of flags) {
        for (const location of locations) {
          const label = `${r.route} (${r.tool}) ${location} ${flag}`;
          invoke.mockClear();
          const req =
            location === 'query' ? request(r, input, `?${flag}=true`) : request(r, input, '', flag);
          const response = await target.fetch(req);
          if (changed) expect(await changed(), label).toEqual([]);
          const call = invoke.mock.calls[0];
          if (call) {
            expect(call[0].name, label).toBe(r.tool);
            if (!r.definition.write) expect(response.status, label).toBe(200);
            expect(
              previewFlags(r.tool).some(
                (key) => (call[2] as Record<string, unknown>)[key] === true,
              ),
              label,
            ).toBe(true);
          } else expect(response.status, label).toBe(400);
          if (response.status >= 500)
            expect(await response.json(), label).toMatchObject({ error: { code: 'CONFIG' } });
        }
      }
    }
  } finally {
    invoke.mockRestore();
  }
}

it('checks both flags and an unflagged control at every write or preview binding', async () => {
  expect(
    routes
      .filter((r) => r.bodyKey)
      .map((r) => `${r.tool}.${r.bodyKey}`)
      .sort(),
  ).toEqual(content);
  await sweepRoutes(router({} as TenantDb, Z), writeInputs(new Proxy({} as Ids, { get: () => Z })));
});

describe.skipIf(databaseUrl() === null)('REST write safety', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    h = await authHarness();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await h?.close();
  });

  it('refuses or previews both spellings in query and body', async () => {
    const { t } = h;
    const { ws, ids } = await sweepTools(t, '').fixture('standard');
    const inputs = writeInputs(ids);
    const { access, userId, grant } = await accessFixture(h);
    inputs.reconnect_agent = grant;
    const owner = router(t.db, access.workspaceId, userId, h.auth);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected provider call'));
    await sweepRoutes(router(t.db, ws), inputs, await watchTables(t), owner);
  });
});
