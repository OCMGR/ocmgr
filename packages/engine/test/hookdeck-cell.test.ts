import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readCredentials, setCredentials } from '../src/connections.js';
import {
  CELL_DESTINATION,
  CELL_TRANSFORMATION,
  GATEWAY_HEADER,
  prepareConnectionWebhook,
  sweepGatewayRotations,
  trustedGatewayDelivery,
  type WebhookOptions,
} from '../src/hookdeck.js';

const sourceUrl = 'https://hooks-test.community.test/e/src';
type Body = Record<string, unknown> & { name?: string; rules?: Record<string, unknown>[] };

/**
 * A gateway with Hookdeck's upsert semantics that matter here: resources upsert
 * by name, and a connection keeps the destination it was created with whatever a
 * later upsert names (the 2026-12-11 spike).
 */
function gateway() {
  const calls: { method: string; path: string; body?: Body }[] = [];
  const sources = new Map<string, Record<string, unknown>>();
  const destinations = new Map<string, Record<string, unknown>>();
  const transformations = new Map<string, Record<string, unknown>>();
  const connections = new Map<string, Record<string, unknown>>();
  const byId = <T extends Record<string, unknown>>(map: Map<string, T>, id: string) =>
    [...map.values()].find((value) => value.id === id);
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const target = new URL(String(url));
    const parts = target.pathname.split('/').slice(2);
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : undefined;
    const method = init?.method ?? 'GET';
    calls.push({ method, path: parts.join('/') + target.search, ...(body ? { body } : {}) });
    const [kind, id, action] = parts;
    const found = (value: unknown) =>
      value ? Response.json(value) : new Response('', { status: 404 });
    if (method === 'GET') {
      if (kind === 'connections' && !id) return Response.json({ models: [] });
      if (kind === 'connections') return found(byId(connections, id ?? ''));
      if (kind === 'transformations') return found(byId(transformations, id ?? ''));
      if (kind === 'destinations' && !id) {
        const name = target.searchParams.get('name');
        return Response.json({
          models: [...destinations.values()]
            .filter((value) => value.name === name)
            .map(({ id, name }) => ({ id, name })),
        });
      }
      return found(byId(destinations, id ?? ''));
    }
    if (kind === 'sources') {
      const source = {
        id: `src_${sources.size + 1}`,
        ...sources.get(body?.name ?? ''),
        name: body?.name,
        url: sourceUrl,
        type: body?.type,
        authenticated: body?.type !== 'WEBHOOK',
      };
      sources.set(String(body?.name), source);
      return Response.json(source);
    }
    if (kind === 'destinations') {
      const prior = destinations.get(String(body?.name));
      if (method === 'POST' && prior) return new Response('', { status: 409 });
      if (method === 'PUT' && id && prior?.id !== id) return new Response('', { status: 404 });
      const destination = {
        id: prior?.id ?? `dst_${destinations.size + 1}`,
        name: body?.name,
        type: 'HTTP',
        config: body?.config,
      };
      destinations.set(String(body?.name), destination);
      return Response.json(destination);
    }
    if (kind === 'transformations') {
      const prior = id ? byId(transformations, id) : transformations.get(String(body?.name));
      if (id && !prior) return new Response('', { status: 404 });
      const transformation = {
        ...prior,
        id: prior?.id ?? `trs_${transformations.size + 1}`,
        name: body?.name ?? prior?.name,
        code: body?.code ?? prior?.code,
        env: body?.env,
      };
      transformations.set(String(transformation.name), transformation);
      return Response.json(transformation);
    }
    if (kind === 'connections' && action === 'disable') {
      const connection = byId(connections, id ?? '');
      if (!connection) return new Response('', { status: 404 });
      connection.disabled_at = '2026-12-11T15:00:00Z';
      return Response.json(connection);
    }
    const name = String(body?.name);
    const prior = connections.get(name);
    const source = byId(sources, String(body?.source_id));
    const connection = {
      id: prior?.id ?? `web_${connections.size + 1}`,
      name,
      team_id: 'team_1',
      source,
      destination: prior?.destination ?? { id: body?.destination_id },
      rules: body?.rules,
      disabled_at: prior?.disabled_at ?? null,
    };
    connections.set(name, connection);
    return Response.json(connection);
  });
  return {
    calls,
    fetcher,
    destinations,
    transformations,
    connections,
    writes: (from = 0) =>
      calls
        .slice(from)
        .filter((call) => call.method !== 'GET')
        .map((call) => call.path),
    cell: () => destinations.get(CELL_DESTINATION) as { id: string; config: Body } | undefined,
  };
}

const policy = (g: ReturnType<typeof gateway>) =>
  g.cell()?.config.delivery_policy as { groups?: Record<string, unknown> } | undefined;

describe.skipIf(databaseUrl() === null)('cell-paced webhook gateway (ADR 0058)', () => {
  let t: TestDatabase, ws: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const secretKeys: Record<string, string> = {
    github: 'webhook_secret',
    discourse: 'webhookSecret',
    circle: 'secret',
  };
  const create = (kind: string) =>
    t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { connector: kind } })
        .where(eq(schema.connections.id, id));
      await setCredentials(tx, id, {
        webhook_secret: 'github-secret',
        webhookSecret: 'discourse-secret',
        ...(kind === 'circle' ? { secret: 'circle-url-secret-'.repeat(4) } : {}),
      });
      return id;
    });
  type Extra = { [K in keyof WebhookOptions]?: WebhookOptions[K] | undefined };
  const options = (fetcher: typeof fetch, extra: Extra = {}): WebhookOptions => {
    const merged: Extra = {
      publicUrl: 'https://app.community.test',
      apiKey: 'operator-key',
      fetch: fetcher,
      cellRate: '5',
      deliveryRate: '3',
      connectorFor: (row) =>
        ({
          name: row.config.connector,
          handleWebhook: async () => ({ fragments: [], activities: [] }),
          verifyWebhook: () => {},
          webhookSecretKey: secretKeys[String(row.config.connector)],
          ...(row.config.connector === 'discourse'
            ? { webhookUrlSecretKey: 'webhookUrlSecret' }
            : {}),
        }) as unknown as Connector,
      credentialsFor: (_connector, stored) => stored,
      ...extra,
    };
    return Object.fromEntries(
      Object.entries(merged).filter(([, value]) => value !== undefined),
    ) as unknown as WebhookOptions;
  };
  const stored = (id: string) => t.db.tenant(ws, (tx) => readCredentials(tx, id));
  const savedState = async (id: string) => JSON.parse((await stored(id)).hookdeckState ?? '{}');

  it('routes a new connection through the shared paced destination and its own transformation', async () => {
    const id = await create('github'),
      g = gateway();
    const result = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    expect(result).toMatchObject({ url: sourceUrl, transport: 'hookdeck', status: 'ready' });
    const token = (await stored(id)).hookdeckDeliveryToken as string;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(g.cell()?.config).toEqual({
      url: 'https://app.community.test',
      auth_type: null,
      path_forwarding_disabled: false,
      http_method: 'POST',
      delivery_policy: {
        rate: 5,
        period: 'second',
        groups: { key: 'headers.x-ocmgr-connection', rate: 3, rate_period: 'second' },
      },
    });
    // No key on the shared destination: each route's transformation carries its own.
    expect(JSON.stringify(g.cell())).not.toContain(token);
    const name = `ocmgr-${ws}-${id}`;
    expect(g.transformations.get(name)).toMatchObject({
      code: CELL_TRANSFORMATION,
      env: {
        TOKEN: token,
        CONNECTION: id,
        RECEIVER_PATH: `/webhooks/github/${id}`,
        FORWARD_PATH: '0',
      },
    });
    const connection = g.connections.get(`${name}-cell`);
    expect(connection?.destination).toEqual({ id: g.cell()?.id });
    expect((connection?.rules as Body[] | undefined)?.map((rule) => rule.type)).toEqual([
      'transform',
      'retry',
    ]);
    expect(await savedState(id)).toMatchObject({
      mode: 'cell',
      transformationId: g.transformations.get(name)?.id,
      destinationId: g.cell()?.id,
      connectionId: connection?.id,
    });
    const credentials = await stored(id);
    expect(trustedGatewayDelivery({ [GATEWAY_HEADER]: token }, credentials, id)).toBe(true);
    // Repeating is an upsert of the same resources.
    const from = g.calls.length;
    expect(await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher))).toEqual(result);
    expect(g.writes(from)).toEqual([
      `destinations/${g.cell()?.id}`,
      'sources',
      'transformations',
      'connections',
    ]);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(token);
  });

  it('refuses to move a prepared route without changing its URL, token or live connection', async () => {
    const id = await create('discourse'),
      g = gateway();
    const own = await prepareConnectionWebhook(
      t.db,
      ws,
      id,
      options(g.fetcher, { cellRate: undefined }),
    );
    const before = await stored(id);
    const old = JSON.parse(before.hookdeckState ?? '{}');
    expect(old.mode).toBeUndefined();
    const from = g.calls.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      const moved = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      expect(moved).toMatchObject({ status: 'unavailable', url: own.url });
      expect(moved.hint).toContain('not supported safely');
    }
    expect(await stored(id)).toEqual(before);
    const oldConnection = [...g.connections.values()].find((c) => c.id === old.connectionId);
    expect(oldConnection?.disabled_at).toBeNull();
    expect(g.calls.slice(from)).toEqual([]);
    expect(g.connections.size).toBe(1);
  });

  it('refuses moving a cell route back to a dedicated destination', async () => {
    const id = await create('github'),
      g = gateway();
    const own = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const from = g.calls.length;
    const back = await prepareConnectionWebhook(
      t.db,
      ws,
      id,
      options(g.fetcher, { cellRate: undefined }),
    );
    expect(back).toMatchObject({ status: 'unavailable', url: own.url });
    expect(back.hint).toContain('OCMGR_HOOKDECK_CELL_RATE');
    expect(g.writes(from)).toEqual([]);
  });

  it('keeps other connections’ kind overrides on the shared destination', async () => {
    const g = gateway();
    const slow = await create('discourse'),
      fast = await create('github');
    const rates = { deliveryRates: 'discourse=1/minute' };
    await prepareConnectionWebhook(t.db, ws, slow, options(g.fetcher, rates));
    expect(g.cell()?.config.delivery_policy).toMatchObject({
      groups: { overrides: { [slow]: { rate: 1, rate_period: 'minute' } } },
    });
    await prepareConnectionWebhook(t.db, ws, fast, options(g.fetcher, rates));
    expect(policy(g)?.groups?.overrides).toEqual({ [slow]: { rate: 1, rate_period: 'minute' } });
    // A kind whose rate returns to the default loses its override.
    await prepareConnectionWebhook(t.db, ws, slow, options(g.fetcher));
    expect(g.cell()?.config.delivery_policy).toMatchObject({
      groups: { key: 'headers.x-ocmgr-connection', rate: 3 },
    });
    expect(policy(g)?.groups).not.toHaveProperty('overrides');
  });

  it.each([true, false])(
    'retries a lost connection response in its original mode (cell=%s)',
    async (cell) => {
      const id = await create('github'),
        g = gateway();
      const lost: typeof fetch = async (url, init) => {
        const response = await g.fetcher(url, init);
        if (init?.method === 'PUT' && new URL(String(url)).pathname.endsWith('/connections'))
          throw new Error('Response lost after write');
        return response;
      };
      const shape = { cellRate: cell ? '5' : undefined };
      const first = await prepareConnectionWebhook(t.db, ws, id, options(lost, shape));
      expect(first.status).toBe('unavailable');
      expect(g.connections.size).toBe(1);
      const from = g.calls.length;
      const changed = await prepareConnectionWebhook(
        t.db,
        ws,
        id,
        options(g.fetcher, { cellRate: cell ? undefined : '5' }),
      );
      expect(changed.status).toBe('unavailable');
      expect(g.calls.slice(from)).toEqual([]);
      expect((await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher, shape))).status).toBe(
        'ready',
      );
      expect(g.connections.size).toBe(1);
    },
  );

  it('does not publish a route when the gateway omits the requested pacing policy', async () => {
    const id = await create('github'),
      g = gateway();
    const ignored: typeof fetch = async (url, init) => {
      const response = await g.fetcher(url, init);
      if (init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/destinations')) {
        const destination = g.cell();
        if (!destination) throw new Error('Expected shared destination');
        delete destination.config.delivery_policy;
        return Response.json(destination);
      }
      return response;
    };
    const result = await prepareConnectionWebhook(t.db, ws, id, options(ignored));
    expect(result).toMatchObject({ status: 'unavailable' });
    expect(result.hint).toContain('did not confirm');
    expect(g.writes()).toEqual(['destinations']);
    expect(await savedState(id)).not.toHaveProperty('url');
  });

  it('keeps a shared destination bound to its cell during preparation and rotation', async () => {
    const id = await create('github'),
      g = gateway();
    const ready = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const existing = g.cell();
    if (!existing) throw new Error('Expected a prepared cell');
    const original = await stored(id);
    existing.config.url = 'https://other-cell.test';
    const from = g.calls.length;
    for (const rotateDeliveryToken of [true, false]) {
      const result = await prepareConnectionWebhook(
        t.db,
        ws,
        id,
        options(g.fetcher, { rotateDeliveryToken }),
      );
      expect(result).toMatchObject({ status: 'unavailable', url: ready.url });
      expect(g.writes(from)).toEqual([]);
      expect(await stored(id)).toEqual(original);
      expect(existing.config.url).toBe('https://other-cell.test');
    }
  });

  it('forwards a URL secret through the filter, then the transformation', async () => {
    const id = await create('circle'),
      g = gateway();
    const result = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const secret = (await stored(id)).secret as string;
    const suffix = `/${encodeURIComponent(secret)}`;
    expect(result).toMatchObject({ status: 'ready', url: `${sourceUrl}${suffix}` });
    const name = `ocmgr-${ws}-${id}`;
    expect(g.connections.get(`${name}-cell`)?.rules).toEqual([
      { type: 'filter', path: { $eq: suffix } },
      { type: 'transform', transformation_id: g.transformations.get(name)?.id },
      expect.objectContaining({ type: 'retry' }),
    ]);
    expect(g.transformations.get(name)?.env).toMatchObject({
      RECEIVER_PATH: `/webhooks/circle/${id}`,
      FORWARD_PATH: '1',
    });
    expect(JSON.stringify(g.transformations.get(name))).not.toContain(secret);
    expect(JSON.stringify(g.cell())).not.toContain(secret);
  });

  it('rotates by updating only the route’s transformation, also from the sweep', async () => {
    const id = await create('github'),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const before = await stored(id);
    const state = JSON.parse(before.hookdeckState ?? '{}');
    const from = g.calls.length;
    // The sweep passes no rates: a rotation follows the route's saved shape.
    const result = await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher, { cellRate: undefined, deliveryRate: undefined }),
      rotateDeliveryToken: true,
    });
    expect(result).toMatchObject({ status: 'ready', deliveryTokenRotation: 'complete' });
    expect(g.writes(from)).toEqual([`transformations/${state.transformationId}`]);
    expect(Object.keys(g.calls.slice(from).find((c) => c.method === 'PUT')?.body ?? {})).toEqual([
      'env',
    ]);
    const after = await stored(id);
    expect(after.hookdeckDeliveryToken).not.toBe(before.hookdeckDeliveryToken);
    expect(g.transformations.get(`ocmgr-${ws}-${id}`)?.env).toMatchObject({
      TOKEN: after.hookdeckDeliveryToken,
    });
    expect(
      trustedGatewayDelivery(
        { [GATEWAY_HEADER]: before.hookdeckDeliveryToken as string },
        after,
        id,
      ),
    ).toBe(false);
    const totals = await sweepGatewayRotations(t.db, [ws], options(g.fetcher));
    expect(totals).toMatchObject({ pending: 0, failed: 0 });
  });

  it('finishes a lost rotation response through the sweep without pacing settings', async () => {
    const id = await create('github'),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const state = await savedState(id);
    const before = await stored(id);
    const remote = g.transformations.get(`ocmgr-${ws}-${id}`);
    if (!remote) throw new Error('Missing transformation');
    const lost: typeof fetch = async (url, init) => {
      const result = await g.fetcher(url, init);
      if (init?.method === 'PUT') throw new Error('Lost acknowledgement');
      return result;
    };
    const rotated = await prepareConnectionWebhook(
      t.db,
      ws,
      id,
      options(lost, { rotateDeliveryToken: true }),
    );
    expect(rotated.deliveryTokenRotation).toBe('pending');
    const pending = await savedState(id);
    const settings = options(g.fetcher, { cellRate: undefined, deliveryRate: undefined });
    const changed = g.transformations.get(String(remote.name));
    if (!changed) throw new Error('Missing updated transformation');
    changed.code = '// paused for maintenance';
    const start = g.calls.length;
    expect((await prepareConnectionWebhook(t.db, ws, id, settings)).status).toBe('unavailable');
    expect(g.writes(start)).toEqual([]);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(before.hookdeckDeliveryToken);

    changed.code = CELL_TRANSFORMATION;
    expect(await sweepGatewayRotations(t.db, [ws], settings)).toMatchObject({
      pending: 1,
      finished: 1,
      failed: 0,
    });
    expect(g.writes(start)).toEqual([`transformations/${state.transformationId}`]);
    expect((await stored(id)).hookdeckDeliveryToken).toBe(pending.pendingDeliveryToken.token);
  });

  it.each(['path', 'code'])(
    'refuses rotation when the transformation %s changed at the gateway',
    async (changed) => {
      const id = await create('github'),
        g = gateway();
      await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
      const name = `ocmgr-${ws}-${id}`;
      const transformation = g.transformations.get(name) as {
        env: Record<string, string>;
        code: string;
      };
      if (changed === 'path')
        transformation.env = { ...transformation.env, RECEIVER_PATH: '/elsewhere' };
      else transformation.code = '// retired route';
      const before = await stored(id);
      const from = g.calls.length;
      const result = await prepareConnectionWebhook(t.db, ws, id, {
        ...options(g.fetcher),
        rotateDeliveryToken: true,
      });
      expect(result.status).toBe('unavailable');
      expect(g.writes(from)).toEqual([]);
      expect(await stored(id)).toEqual(before);
    },
  );

  it('keeps the candidate unstaged when the secret-path filter no longer precedes the transformation', async () => {
    const id = await create('circle'),
      g = gateway();
    await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher));
    const conn = g.connections.get(`ocmgr-${ws}-${id}-cell`);
    if (!conn || !Array.isArray(conn.rules)) throw new Error('Expected prepared connection rules');
    const [filter, transform, retry] = conn.rules;
    conn.rules = [transform, filter, retry];
    const before = await stored(id),
      from = g.calls.length;
    const result = await prepareConnectionWebhook(
      t.db,
      ws,
      id,
      options(g.fetcher, { rotateDeliveryToken: true }),
    );
    expect(result.status).toBe('unavailable');
    expect(g.writes(from)).toEqual([]);
    expect(await stored(id)).toEqual(before);
  });

  it('validates every pacing setting before any gateway or vault write', async () => {
    for (const extra of [
      { cellRate: 'fast' },
      { cellRate: '0' },
      { deliveryRate: undefined, deliveryRates: 'github=2' },
    ] as Extra[]) {
      const id = await create('github'),
        g = gateway(),
        before = await stored(id);
      const result = await prepareConnectionWebhook(t.db, ws, id, options(g.fetcher, extra));
      expect(result).toMatchObject({ status: 'unavailable', transport: 'direct' });
      expect(result.hint).toMatch(/OCMGR_HOOKDECK_(CELL_RATE|CONNECTION_RATES)/);
      expect(g.calls).toHaveLength(0);
      expect(await stored(id)).toEqual(before);
    }
  });

  it('previews the cell route without writing', async () => {
    const id = await create('github'),
      g = gateway();
    const result = await prepareConnectionWebhook(t.db, ws, id, {
      ...options(g.fetcher),
      dryRun: true,
    });
    expect(result).toMatchObject({ status: 'preview' });
    expect(result.hint).toContain('paced destination');
    expect(g.writes()).toEqual([]);
  });
});
