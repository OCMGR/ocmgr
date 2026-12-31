/**
 * The hosted read-only switch over HTTP, against a real database.
 *
 * Billing lives in the control plane; this instance only hears a status and two
 * dates. Three things are asserted here because each is a property of the *app*:
 *
 * 1. `POST /webhooks/control/hosting` verifies a signature over the bytes that
 *    arrived and stores the newest state, so a retry or a replay changes nothing.
 * 2. The gate refuses writes with a 402 that names the fix, on REST and MCP, and
 *    refuses nothing else. Reads, exports, keys and erasure keep working.
 * 3. A self-hosted instance has no gate and no such route, whatever is stored.
 */
import { randomUUID } from 'node:crypto';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { createApiKey } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedWorkspace, setHosting } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const SECRET = 'a-control-secret-nobody-else-has';
const DAY = 24 * 60 * 60 * 1000;
const MANAGE_URL = 'https://polar.sh/ocmgr/portal';

/** The subscription ended, and its grace period ran out yesterday. */
const readOnly = (h: ApiHarness) =>
  setHosting(h.t, {
    status: 'canceled',
    readOnlyAt: new Date(Date.now() - DAY),
    pausedAt: new Date(Date.now() + 15 * DAY),
    manageUrl: MANAGE_URL,
  });

const body = (patch: Record<string, unknown> = {}) => ({
  status: 'active',
  readOnlyAt: null,
  pausedAt: null,
  manageUrl: MANAGE_URL,
  sentAt: new Date().toISOString(),
  ...patch,
});

function send(
  h: ApiHarness,
  payload: unknown,
  options: { id?: string; secret?: string; timestamp?: number } = {},
) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const id = options.id ?? `hosting:${randomUUID()}`;
  return h.request('/webhooks/control/hosting', {
    method: 'POST',
    token: null,
    body: raw,
    headers: {
      'webhook-id': id,
      'x-ocmgr-forward-signature': signForward(
        raw,
        id,
        options.secret ?? SECRET,
        options.timestamp,
      ),
    },
  });
}

describe.skipIf(databaseUrl() === null)('a hosted instance', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness({ auth: true, hosted: true, controlSecret: SECRET });
  });
  afterAll(async () => {
    await h?.close();
  });
  const hosting = async () =>
    (await h.json<{ hosting: Record<string, unknown> }>('/v1/stats')).hosting;
  const write = () =>
    h.request('/v1/tags', { method: 'POST', body: JSON.stringify({ name: `t-${randomUUID()}` }) });

  describe('the control plane message', () => {
    it('turns writing off and on again, and tells people where to pay', async () => {
      await setHosting(h.t, null);
      expect(await hosting()).toMatchObject({ hosted: true, status: null, state: 'open' });

      const readOnlyAt = new Date(Date.now() + 14 * DAY).toISOString();
      const pausedAt = new Date(Date.now() + 30 * DAY).toISOString();
      const grace = await send(h, body({ status: 'past_due', readOnlyAt, pausedAt }));
      expect(grace.status).toBe(202);
      expect(await grace.json()).toEqual({ stored: true });
      expect(await hosting()).toMatchObject({
        status: 'past_due',
        state: 'grace',
        writes: true,
        readOnlyAt,
        manageUrl: MANAGE_URL,
      });
      expect((await write()).status).toBe(201);

      const past = new Date(Date.now() - 1000).toISOString();
      await send(h, body({ status: 'canceled', readOnlyAt: past, pausedAt }));
      expect(await hosting()).toMatchObject({ state: 'read_only', writes: false });
      expect((await write()).status).toBe(402);

      await send(h, body());
      expect(await hosting()).toMatchObject({ state: 'open', writes: true, message: null });
      expect((await write()).status).toBe(201);
    });

    it('reports when a cancelled subscription ends, and stops nothing yet', async () => {
      await setHosting(h.t, null);
      const endsAt = new Date(Date.now() + 31 * DAY).toISOString();
      expect(await (await send(h, body({ endsAt }))).json()).toEqual({ stored: true });
      expect(await hosting()).toMatchObject({ status: 'active', state: 'open', endsAt });
      expect((await write()).status).toBe(201);

      // Somebody resumed it, or the control plane is older than the field.
      await send(h, body());
      expect(await hosting()).toMatchObject({ status: 'active', endsAt: null });
    });

    it('ignores a message that a newer one overtook', async () => {
      await setHosting(h.t, null);
      const now = Date.now();
      await send(h, body({ sentAt: new Date(now).toISOString() }));
      const repeat = await send(
        h,
        body({ status: 'canceled', sentAt: new Date(now).toISOString() }),
      );
      expect(repeat.status).toBe(202);
      expect(await repeat.json()).toEqual({ stored: false });
      expect(await hosting()).toMatchObject({ status: 'active' });
      const late = await send(
        h,
        body({
          status: 'canceled',
          readOnlyAt: new Date(now - DAY).toISOString(),
          sentAt: new Date(now - 1000).toISOString(),
        }),
      );
      expect(late.status).toBe(202);
      expect(await late.json()).toEqual({ stored: false });
      expect((await write()).status).toBe(201);
    });

    it('stores nothing without a fresh signature made for this route', async () => {
      await readOnly(h);
      for (const options of [
        { secret: 'wrong' },
        { id: 'sign-in:x' },
        { id: 'app-tenants:x' },
        { id: `hosting:${'x'.repeat(129)}` },
        { timestamp: Math.floor(Date.now() / 1000) - 600 },
      ])
        expect((await send(h, body(), options)).status, JSON.stringify(options)).toBe(401);
      expect(await hosting()).toMatchObject({ state: 'read_only' });
    });

    it.each([
      ['not json', 'not json'],
      ['an unknown status', body({ status: 'trialing' })],
      ['a link that is not https', body({ manageUrl: 'javascript:alert(1)' })],
      ['a date without a zone', body({ readOnlyAt: '2026-12-26' })],
      ['pause without read-only', body({ pausedAt: new Date().toISOString() })],
      [
        'pause before read-only',
        body({ pausedAt: new Date(0).toISOString(), readOnlyAt: new Date(1).toISOString() }),
      ],
      ['an unknown field', body({ tier: 'pro' })],
      ['a missing field', { status: 'active' }],
    ])('refuses %s', async (_name, payload) => {
      expect((await send(h, payload)).status).toBe(400);
    });
  });

  describe('the gate', () => {
    it('refuses a write with 402 once the instance is read-only, and says what still works', async () => {
      await readOnly(h);
      const response = await write();
      expect(response.status).toBe(402);
      const { error } = (await response.json()) as {
        error: { code: string; message: string; hint?: string; details?: unknown };
      };
      expect(error.code).toBe('PAYMENT_REQUIRED');
      expect(error.message).toContain('read, search and export');
      expect(error.hint).toContain('Settings → Usage');
      expect(error.details).toMatchObject({ status: 'canceled', manageUrl: MANAGE_URL });
    });

    it.each([false, true])('gates act before execution, including dry_run=%s', async (dry_run) => {
      await readOnly(h);
      const response = await h.request('/v1/act', {
        method: 'POST',
        body: JSON.stringify({ code: "throw new Error('must not execute')", dry_run }),
      });
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({ error: { code: 'PAYMENT_REQUIRED' } });
    });

    /**
     * Merge undo and segment changes affect the community's membership and counts.
     * The gate covers them through their write scopes; explicit assertions keep
     * a route omitted from that boundary from silently accepting unpaid writes.
     */
    it('refuses the four highest-blast-radius writes too, and stops refusing them once the subscription is paid', async () => {
      const bulk = () =>
        h.request('/v1/merges:bulk-undo', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ filter: { method: 'deterministic:verified_email' }, reason: 'x' }),
        });
      const undo = () =>
        h.request(`/v1/audit-groups/${randomUUID()}/undo`, {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ reason: 'x' }),
        });
      const patchSegment = () =>
        h.request('/v1/segments/gated-segment', {
          method: 'PATCH',
          body: JSON.stringify({ description: 'rewritten while read-only' }),
        });
      const refreshSegment = () =>
        h.request('/v1/segments/gated-segment/refresh', { method: 'POST', body: '{}' });

      // The segment has to exist, or a 404 would stand in for a 402 and the
      // assertion would pass for the wrong reason.
      await setHosting(h.t, null);
      const seeded = await h.request('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: 'gated-segment' }),
      });
      expect(seeded.status, await seeded.clone().text()).toBe(201);

      await readOnly(h);
      for (const [name, call] of [
        ['merges:bulk-undo', bulk],
        ['audit-groups/{id}/undo', undo],
        ['segments/{id} PATCH', patchSegment],
        ['segments/{id}/refresh', refreshSegment],
      ] as const) {
        const response = await call();
        expect(response.status, name).toBe(402);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code, name).toBe('PAYMENT_REQUIRED');
      }

      /*
       * And the 402 came from the subscription rather than from the path not being
       * there: once it is paid the same four calls reach their handlers, which
       * answer for their own reasons (nothing selected, no such group).
       */
      await setHosting(h.t, null);
      expect((await bulk()).status).toBeLessThan(400);
      expect((await undo()).status).not.toBe(402);
      expect((await patchSegment()).status).toBe(200);
      expect((await refreshSegment()).status).toBe(200);
      await readOnly(h);
    });

    /**
     * Sink writes reach another company's database (ADR 0031). The gate covers
     * their write scopes too: a read-only instance must not keep backfilling CRM
     * records and consuming storage outside this instance.
     */
    it('refuses the sink writes, which are writes into somebody else’s system', async () => {
      const id = randomUUID();
      const calls = [
        [
          'sinks POST',
          () =>
            h.request('/v1/sinks', {
              method: 'POST',
              token: h.adminToken,
              body: JSON.stringify({
                name: 'gated',
                mapping: 'hubspot',
                connection_id: randomUUID(),
              }),
            }),
        ],
        [
          'sinks/{id} PATCH',
          () =>
            h.request(`/v1/sinks/${id}`, {
              method: 'PATCH',
              token: h.adminToken,
              body: JSON.stringify({ name: 'gated' }),
            }),
        ],
        [
          'sinks/{id}/verify',
          () =>
            h.request(`/v1/sinks/${id}/verify`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
        [
          'sinks/{id}/backfill',
          () =>
            h.request(`/v1/sinks/${id}/backfill`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
        [
          'sinks/{id}/test',
          () =>
            h.request(`/v1/sinks/${id}/test`, {
              method: 'POST',
              token: h.adminToken,
              body: JSON.stringify({ member_id: randomUUID() }),
            }),
        ],
        [
          'sinks/{id}/delete',
          () =>
            h.request(`/v1/sinks/${id}/delete`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
      ] as const;
      await readOnly(h);
      for (const [name, call] of calls) {
        const response = await call();
        expect(response.status, name).toBe(402);
        expect(((await response.json()) as { error: { code: string } }).error.code, name).toBe(
          'PAYMENT_REQUIRED',
        );
      }
      // And the reads beside them are never refused: a read-only instance can
      // still see where its people were written to.
      for (const path of ['/v1/sinks', '/v1/sink-deliveries']) {
        expect((await h.request(path, { token: h.adminToken })).status, path).toBe(200);
      }
      // The 402 came from the subscription, not from the path: once paid, the
      // same calls reach their handlers and answer for their own reasons.
      await setHosting(h.t, null);
      for (const [name, call] of calls) {
        expect((await call()).status, name).not.toBe(402);
      }
      await readOnly(h);
    });

    it('keeps existing tags readable and refuses new ones after the subscription ends', async () => {
      await setHosting(h.t, null);
      const prefix = randomUUID();
      const kept = `${prefix}-before`;
      const refused = `${prefix}-after`;
      const create = (name: string) =>
        h.request('/v1/tags', { method: 'POST', body: JSON.stringify({ name }) });
      expect((await create(kept)).ok).toBe(true);
      await readOnly(h);
      const reply = await create(refused);
      expect(reply.status).toBe(402);
      expect(await reply.json()).toMatchObject({
        error: {
          code: 'PAYMENT_REQUIRED',
          message: expect.stringContaining('read, search and export'),
        },
      });
      const list = await h.request(`/v1/tags?query=${prefix}`);
      expect(list.status).toBe(200);
      const { tags } = (await list.json()) as { tags: { name: string }[] };
      expect(tags.map((tag) => tag.name)).toEqual([kept]);
    });

    it('lets every read through while writes are refused', async () => {
      for (const path of ['/v1/members', '/v1/stats', '/v1/tags', '/v1/export']) {
        expect((await h.request(path)).status, path).toBe(200);
      }
    });

    /**
     * A filter is a tree of nested objects and arrays, so `preview_segment`
     * takes a POST body. It is still read-scoped: the gate uses the route's
     * scope, not its method, so a read-only instance can inspect who a filter
     * selects, as ADR 0018 requires for every read.
     */
    it('never refuses a read, even one that had to be a POST', async () => {
      const preview = await h.request('/v1/segments/preview', {
        method: 'POST',
        body: JSON.stringify({
          filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
        }),
      });
      expect(preview.status, await preview.clone().text()).toBe(200);
      expect(await preview.json()).toMatchObject({ count: expect.any(Number) });

      // And the gate is still a gate: the write beside it is still 402.
      const write = await h.request('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: `not-while-read-only-${Date.now()}` }),
      });
      expect(write.status).toBe(402);
    });

    it('exempts API keys and erasure', async () => {
      // A credential is how somebody leaves with their data.
      const key = await h.request('/v1/api-keys', {
        method: 'POST',
        token: null,
        cookies: await (h.signIn as NonNullable<ApiHarness['signIn']>)('leaving@example.com'),
        body: JSON.stringify({ name: 'export', scopes: ['read'] }),
      });
      expect(key.status).toBe(201);

      // Erasure is owed to a third party, not to us (ADR 0016).
      const erase = await h.request('/community/v1/user/nobody%40example.com', {
        method: 'DELETE',
        token: h.adminToken,
      });
      expect(erase.status).not.toBe(402);
    });
  });

  /**
   * The fourth write surface (ADR 0009). `workspace_stats.hosting.writes` tells
   * an agent that no surface accepts a write, and the surface an agent holds is
   * this one. Both credentials reach the same `serve()`, where the check lives.
   */
  describe('the hosted MCP endpoint', () => {
    const call = (message: Record<string, unknown>, token?: string) =>
      h.request(`/mcp/${h.workspaceId}`, {
        method: 'POST',
        token: token ?? h.token,
        headers: { accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
      });

    it('refuses callback registration with matching details and allows other callback actions', async () => {
      await readOnly(h);
      const subscription = 'cr_test';
      for (const action of [
        'subscribe',
        'verify',
        'claim',
        'checkpoint',
        'unsubscribe',
        'refresh',
      ]) {
        const input = { subscription, action };
        const rest = await h.request('/v1/automations/callback', {
          method: 'POST',
          body: JSON.stringify(input),
        });
        const mcp = await call({
          method: 'tools/call',
          params: { name: 'automation_callback', arguments: input },
        });
        if (action === 'subscribe') {
          expect(rest.status).toBe(402);
          expect(mcp.status).toBe(402);
          const { error } = (await rest.json()) as { error: unknown };
          expect(error).toMatchObject({
            code: 'PAYMENT_REQUIRED',
            hint: expect.stringContaining('Settings'),
            details: { manageUrl: MANAGE_URL },
          });
          expect(await mcp.json()).toMatchObject({ error: { data: error } });
        } else {
          expect(rest.status, action).not.toBe(402);
          expect(mcp.status, action).toBe(200);
        }
      }
    });

    it('allows agent disconnection on both surfaces and still requires admin scope', async () => {
      await readOnly(h);
      const input = { client_id: randomUUID(), user_id: randomUUID() };
      const rest = (token: string) =>
        h.request('/v1/agent-connections/disconnect', {
          method: 'POST',
          token,
          body: JSON.stringify(input),
        });
      expect((await rest(h.token)).status).toBe(403);
      expect((await rest(h.adminToken)).status).toBe(404);
      const mcp = await call(
        { method: 'tools/call', params: { name: 'disconnect_agent', arguments: input } },
        h.adminToken,
      );
      expect(mcp.status).toBe(200);
    });

    it('keeps workspace creation behind the gate on REST and MCP', async () => {
      await readOnly(h);
      const rest = await h.request('/v1/workspaces', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ name: 'Refused child' }),
      });
      expect(rest.status).toBe(402);
      const mcp = await call(
        {
          method: 'tools/call',
          params: { name: 'create_workspace', arguments: { name: 'Refused MCP child' } },
        },
        h.adminToken,
      );
      expect(mcp.status).toBe(402);
    });

    it('refuses a write tool with 402 once the instance is read-only', async () => {
      await readOnly(h);
      const response = await call({
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: `mcp-${Date.now()}` } },
      });
      expect(response.status).toBe(402);
      const body = (await response.json()) as { error: { message: string } };
      // The subscription's own sentence, not "not permitted": the fix is a payment, not a
      // scope and not `OCMGR_MCP_WRITE`.
      expect(body.error.message).toContain('The subscription has ended.');
      expect(body.error.message).toContain('Settings → Usage');
    });

    it.each([false, true])(
      'gates hosted act before execution, including dry_run=%s',
      async (dry_run) => {
        await readOnly(h);
        const response = await call({
          method: 'tools/call',
          params: {
            name: 'act',
            arguments: { code: "throw new Error('must not execute')", dry_run },
          },
        });
        expect(response.status).toBe(402);
        // Hosted MCP uses the same numeric JSON-RPC error as other gated writes,
        // rather than REST's string error.code or a successful tool result.
        const body = (await response.json()) as { error: { message: string } };
        expect(body).toEqual({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32000,
            message: expect.any(String),
            data: expect.objectContaining({ code: 'PAYMENT_REQUIRED' }),
          },
        });
        expect(body.error.message).toContain('The subscription has ended.');
        expect(body.error.message).toContain('Settings → Usage');
        expect(body.error.message).not.toContain('must not execute');
      },
    );

    it('lets a read tool through on the same read-only instance', async () => {
      const response = await call({
        method: 'tools/call',
        params: { name: 'workspace_stats', arguments: {} },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      expect(body.error).toBeUndefined();
      expect(body.result).toBeDefined();
    });

    /*
     * Key revocation is exempt here as on `/v1`: a read-only instance must be
     * able to revoke a leaked key through its connected agent.
     */
    it('lets a key be revoked here too, as on /v1', async () => {
      const victim = await h.t.db.tenant(h.workspaceId, (tx) =>
        createApiKey(tx, {
          name: `leaked-${Date.now()}`,
          scopes: ['read'],
          createdBy: { type: 'user' },
        }),
      );
      const response = await call(
        {
          method: 'tools/call',
          params: { name: 'revoke_api_key', arguments: { id: victim.id } },
        },
        h.adminToken,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as { error?: unknown; result?: { isError?: boolean } };
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
    });

    it('does not gate a handshake, which names no tool at all', async () => {
      const response = await call({ method: 'tools/list', params: {} });
      expect(response.status).toBe(200);
    });

    it('writes again once the subscription is live', async () => {
      await setHosting(h.t, null);
      const response = await call({
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: `mcp-ok-${Date.now()}` } },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { error?: unknown };
      expect(body.error).toBeUndefined();
    });
  });
});

describe.skipIf(databaseUrl() === null)('a self-hosted instance', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness({ controlSecret: SECRET });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('scopes the instance limit to admins', async () => {
    await seedWorkspace(h.t.system, 'self-host-second', 'Self-host second');
    try {
      vi.stubEnv('OCMGR_MAX_WORKSPACES', undefined);
      expect(await h.json('/v1/settings')).toMatchObject({ workspaceLimit: null });
      vi.stubEnv('OCMGR_MAX_WORKSPACES', '3');
      expect(await h.json('/v1/settings')).toMatchObject({ workspaceLimit: null });
      expect(await h.json('/v1/settings', { token: h.adminToken })).toMatchObject({
        workspaceLimit: { used: 2, max: 3 },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('has no gate and no control route, whatever is stored', async () => {
    await readOnly(h);
    expect((await send(h, body())).status).toBe(404);
    const write = await h.request('/v1/tags', {
      method: 'POST',
      body: JSON.stringify({ name: 'self-host' }),
    });
    expect(write.status).toBe(201);
    const { hosting } = await h.json<{ hosting: object }>('/v1/stats');
    expect(hosting).toMatchObject({ hosted: false, state: 'open', writes: true, manageUrl: null });
  });
});
