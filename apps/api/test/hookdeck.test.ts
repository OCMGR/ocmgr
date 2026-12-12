import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { slackApiConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, GATEWAY_HEADER, readCredentials, setCredentials } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('hosted gateway authorization and Slack delivery', () => {
  let h: ApiHarness, id: string, second: string;
  const now = new Date('2026-09-11T12:00:00Z');
  const secret = 'slack-signing-secret',
    token = 'unique-gateway-delivery-token';
  const logs: unknown[] = [];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', '');
    h = await apiHarness({ now: () => now, requestLog: (_line, fields) => logs.push(fields) });
    const make = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => {
        const connection = await createConnection(
          tx,
          { kind: 'slack', config: { teamId: 'T123' } },
          slackApiConnector as Connector,
        );
        await setCredentials(tx, connection.id, { signingSecret: secret });
        return connection.id;
      });
    id = await make();
    second = await make();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  it('only administrators may prepare URLs and foreign IDs reveal nothing', async () => {
    const path = `/v1/connections/${id}/webhook`;
    for (const key of [h.readToken, h.token]) {
      expect((await h.request(path, { method: 'POST', body: '{}', token: key })).status).toBe(403);
    }
    expect(await h.json(path, { method: 'POST', body: '{}', token: h.adminToken })).toMatchObject({
      status: 'ready',
      transport: 'direct',
      url: `https://ocmgr.test/webhooks/slack/${id}`,
    });
    expect(
      (
        await h.request(`/v1/connections/${randomUUID()}/webhook`, {
          method: 'POST',
          body: '{}',
          token: h.adminToken,
        })
      ).status,
    ).toBe(404);
  });
  const payload = {
    type: 'event_callback',
    team_id: 'T123',
    event_id: 'EvGateway',
    event: {
      type: 'message',
      channel: 'C123',
      user: 'U123',
      ts: '1789120800.000001',
      text: 'never expose gateway credentials',
    },
  };
  const send = (
    connection = id,
    headers: Record<string, string> = {},
    body: unknown = payload,
    ageSeconds = 3600,
  ) => {
    const raw = JSON.stringify(body),
      timestamp = String(Math.floor(now.getTime() / 1000) - ageSeconds);
    return h.request(`/webhooks/slack/${connection}`, {
      method: 'POST',
      token: null,
      body: raw,
      headers: {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex')}`,
        ...headers,
      },
    });
  };
  it('rotates through the admin REST contract without returning keys, retaining original signature checks', async () => {
    const target = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await createConnection(
        tx,
        { kind: 'slack', config: { teamId: 'T123' } },
        slackApiConnector as Connector,
      );
      await setCredentials(tx, connection.id, { signingSecret: secret });
      return connection.id;
    });
    const path = `/v1/connections/${target}/webhook`;
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', 'operator-key');
    const source = {
      id: 'source-rotate',
      url: 'https://hooks.example.test/rotate',
      type: 'SLACK',
      authenticated: true,
    };
    let destinationConfig: Record<string, unknown> = {};
    const route = {
      id: 'connection-rotate',
      source,
      destination: { id: 'destination-rotate' },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        const target = new URL(String(url));
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const { auth, ...config } = destinationConfig;
        if (!body)
          return Response.json(
            target.pathname.endsWith('/connection-rotate')
              ? route
              : {
                  id: 'destination-rotate',
                  type: 'HTTP',
                  config: target.searchParams.has('include') ? { ...config, auth } : config,
                },
          );
        if (target.pathname.endsWith('/sources')) return Response.json(source);
        if (
          target.pathname.endsWith('/destinations') ||
          target.pathname.endsWith('/destination-rotate')
        ) {
          destinationConfig = body.config;
          const { auth: _auth, ...visible } = destinationConfig;
          return Response.json({ id: 'destination-rotate', type: 'HTTP', config: visible });
        }
        return Response.json({ ...route, rules: body.rules });
      }),
    );
    try {
      expect(await h.json(path, { method: 'POST', body: '{}', token: h.adminToken })).toMatchObject(
        { status: 'ready' },
      );
      const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, target));
      const old = before.hookdeckDeliveryToken as string;
      for (const key of [h.readToken, h.token])
        expect(
          (
            await h.request(path, {
              method: 'POST',
              body: JSON.stringify({ rotateDeliveryToken: true }),
              token: key,
            })
          ).status,
        ).toBe(403);
      const rotated = await h.json(path, {
        method: 'POST',
        body: JSON.stringify({ rotateDeliveryToken: true }),
        token: h.adminToken,
      });
      expect(rotated).toMatchObject({ status: 'ready', deliveryTokenRotation: 'complete' });
      const after = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, target));
      const current = after.hookdeckDeliveryToken as string;
      expect(current).not.toBe(old);
      expect(JSON.stringify(rotated)).not.toContain(current);
      expect(JSON.stringify(rotated)).not.toContain(old);
      expect(after.signingSecret).toBe(secret);
      expect(
        (
          await send(
            target,
            { [GATEWAY_HEADER]: old },
            { ...payload, event_id: 'old-rotation-key' },
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await send(
            target,
            { [GATEWAY_HEADER]: current },
            { ...payload, event_id: 'new-rotation-key' },
          )
        ).status,
      ).toBe(202);
      expect(
        (
          await send(
            target,
            { [GATEWAY_HEADER]: current, 'x-slack-signature': 'v0=tampered' },
            { ...payload, event_id: 'forged-rotation-body' },
          )
        ).status,
      ).toBe(401);
      // Every place a request can leave a copy: logs, retained headers, audit rows.
      const [retained, audit] = await h.t.db.tenant(h.workspaceId, async (tx) => [
        await tx
          .select({ headers: schema.inboundEvents.headers })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, target)),
        await tx.select().from(schema.auditEvents),
      ]);
      expect(retained.length).toBeGreaterThan(0);
      for (const leak of [JSON.stringify(logs), JSON.stringify(retained), JSON.stringify(audit)]) {
        expect(leak).not.toContain(current);
        expect(leak).not.toContain(old);
      }
    } finally {
      vi.unstubAllGlobals();
      vi.stubEnv('OCMGR_HOOKDECK_API_KEY', '');
    }
  });
  it('reports an unfinished rotation in connection health and keeps both keys once overdue', async () => {
    const target = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await createConnection(
        tx,
        { kind: 'slack', config: { teamId: 'T123' } },
        slackApiConnector as Connector,
      );
      await setCredentials(tx, connection.id, { signingSecret: secret });
      return connection.id;
    });
    const path = `/v1/connections/${target}`;
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', 'operator-key');
    const source = {
      id: 'source-health',
      url: 'https://hooks.example.test/health',
      type: 'SLACK',
      authenticated: true,
    };
    const route = { id: 'connection-health', source, destination: { id: 'destination-health' } };
    let config: Record<string, unknown> = {};
    let refuseKey = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        const { pathname } = new URL(String(url));
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (!body)
          return Response.json(
            pathname.endsWith('/connection-health')
              ? route
              : { id: 'destination-health', type: 'HTTP', config },
          );
        if (pathname.endsWith('/sources')) return Response.json(source);
        if (pathname.endsWith('/destination-health') && refuseKey)
          return new Response('', { status: 500 });
        if (pathname.endsWith('/destinations') || pathname.endsWith('/destination-health')) {
          config = body.config;
          return Response.json({ id: 'destination-health', type: 'HTTP', config });
        }
        return Response.json({ ...route, rules: body.rules });
      }),
    );
    const health = async () =>
      (await h.json<{ health: unknown }>(path, { token: h.adminToken })).health;
    try {
      await h.json(`${path}/webhook`, { method: 'POST', body: '{}', token: h.adminToken });
      expect(await health()).not.toMatchObject({ reason: 'gateway_rotation_pending' });
      refuseKey = true;
      await h.json(`${path}/webhook`, {
        method: 'POST',
        body: JSON.stringify({ rotateDeliveryToken: true }),
        token: h.adminToken,
      });
      const pending = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, target));
      const saved = JSON.parse(pending.hookdeckState as string);
      expect(await health()).toMatchObject({
        state: 'attention',
        reason: 'gateway_rotation_pending',
        fix: { action: 'finish_rotation' },
        since: saved.pendingDeliveryToken.pendingSince,
      });
      await h.t.db.tenant(h.workspaceId, (tx) =>
        setCredentials(tx, target, {
          ...pending,
          hookdeckState: JSON.stringify({
            ...saved,
            pendingDeliveryToken: {
              ...saved.pendingDeliveryToken,
              pendingSince: '2020-01-01T00:00:00.000Z',
            },
          }),
        }),
      );
      const overdue = await health();
      expect(overdue).toMatchObject({ state: 'attention', reason: 'gateway_rotation_overdue' });
      expect(JSON.stringify(overdue)).not.toContain(saved.pendingDeliveryToken.token);
      // Overdue is an alert, not a change of trust: queued deliveries carrying either pass.
      for (const [name, key] of [
        ['active', pending.hookdeckDeliveryToken as string],
        ['candidate', saved.pendingDeliveryToken.token as string],
      ] as const)
        expect(
          (
            await send(
              target,
              { [GATEWAY_HEADER]: key },
              { ...payload, event_id: `overdue-${name}` },
            )
          ).status,
        ).toBe(202);
      refuseKey = false;
      await h.json(`${path}/webhook`, { method: 'POST', body: '{}', token: h.adminToken });
      expect(((await health()) as { reason?: string }).reason ?? '').not.toContain(
        'gateway_rotation',
      );
    } finally {
      vi.unstubAllGlobals();
      vi.stubEnv('OCMGR_HOOKDECK_API_KEY', '');
    }
  });
  it('names the next step for a deleted route, and that step works', async () => {
    const target = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await createConnection(
        tx,
        { kind: 'slack', config: { teamId: 'T123' } },
        slackApiConnector as Connector,
      );
      await setCredentials(tx, connection.id, { signingSecret: secret });
      return connection.id;
    });
    const path = `/v1/connections/${target}`;
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', 'operator-key');
    const source = {
      id: 'source-deleted',
      url: 'https://hooks.example.test/deleted',
      type: 'SLACK',
      authenticated: true,
    };
    const route = { id: 'connection-deleted', source, destination: { id: 'destination-deleted' } };
    let deleted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        const { pathname } = new URL(String(url));
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (!body)
          return deleted && pathname.endsWith('/connection-deleted')
            ? new Response('', { status: 404 })
            : Response.json({ models: [] });
        if (pathname.endsWith('/sources')) return Response.json(source);
        if (pathname.endsWith('/destinations')) {
          const { auth: _auth, ...visible } = body.config;
          return Response.json({ id: 'destination-deleted', type: 'HTTP', config: visible });
        }
        deleted = false;
        return Response.json({ ...route, rules: body.rules });
      }),
    );
    const prepare = (body: unknown) =>
      h.json(`${path}/webhook`, {
        method: 'POST',
        body: JSON.stringify(body),
        token: h.adminToken,
      });
    try {
      expect(await prepare({})).toMatchObject({ status: 'ready', url: source.url });
      const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, target));
      deleted = true;
      for (const body of [{ rotateDeliveryToken: true }, {}]) {
        const refused = await prepare(body);
        expect(refused).toMatchObject({
          status: 'unavailable',
          url: source.url,
          hint: expect.stringContaining('clear its saved gateway state'),
        });
        expect(refused).not.toHaveProperty('deliveryTokenRotation');
      }
      await h.json(path, {
        method: 'PATCH',
        body: JSON.stringify({
          credentials: { hookdeckState: null, hookdeckDeliveryToken: null },
        }),
        token: h.adminToken,
      });
      expect(await prepare({})).toMatchObject({ status: 'ready', transport: 'hookdeck' });
      const after = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, target));
      expect(after.hookdeckDeliveryToken).not.toBe(before.hookdeckDeliveryToken);
      expect(after.signingSecret).toBe(secret);
    } finally {
      vi.unstubAllGlobals();
      vi.stubEnv('OCMGR_HOOKDECK_API_KEY', '');
    }
  });
  it('direct delivery keeps the timestamp guard, including forged gateway headers', async () => {
    expect((await send(id, {}, { ...payload, event_id: 'fresh' }, 0)).status).toBe(202);
    expect((await send()).status).toBe(401);
    expect(
      (
        await send(id, {
          'x-hookdeck-verified': 'true',
          'x-hookdeck-signature': 'pretend',
          [GATEWAY_HEADER]: token,
        })
      ).status,
    ).toBe(401);
  });
  it('accepts queued signed Slack events only for the authenticated connection and deduplicates them', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, {
        signingSecret: secret,
        hookdeckDeliveryToken: token,
        hookdeckState: JSON.stringify({
          url: 'https://hooks.example.test/s',
          sourceType: 'SLACK',
          sourceAuthDigest: createHash('sha256').update(secret).digest('hex'),
        }),
      }),
    );
    const headers = { [GATEWAY_HEADER]: token };
    const first = await send(id, headers),
      retry = await send(id, headers);
    expect(first.status).toBe(202);
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ duplicate: true });
    expect((await send(second, headers)).status).toBe(401);
    expect((await send(id, { [GATEWAY_HEADER]: 'wrong' })).status).toBe(401);
    expect((await send(id, { ...headers, 'x-slack-signature': 'v0=forged' })).status).toBe(401);
    expect((await send(id, headers, { ...payload, team_id: 'TOTHER' })).status).toBe(401);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
    );
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(logs)).not.toContain(token);
  });
  it('stops trusting queued timestamps when the source signing secret changes', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, id);
      await setCredentials(tx, id, { ...credentials, signingSecret: 'rotated-secret' });
    });
    expect((await send(id, { [GATEWAY_HEADER]: token })).status).toBe(401);
  });
});
