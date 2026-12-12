import { createHash } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as credentials from '../src/credentials.js';
import * as audit from '../src/decision-audit.js';
import {
  CELL_TRANSFORMATION,
  cellDeliveryPolicy,
  hookdeckCellPacing,
  hookdeckDeliveryRateFor,
  parseHookdeckDeliveryRate,
  prepareCellDestination,
  prepareConnectionWebhook,
  trustedGatewayDelivery,
  type WebhookOptions,
} from '../src/hookdeck.js';

afterEach(() => vi.restoreAllMocks());

describe('Hookdeck delivery rate configuration', () => {
  it.each([
    ['1', 1, 'second'],
    ['5/second', 5, 'second'],
    [' 300 / minute ', 300, 'minute'],
    ['9000/hour', 9000, 'hour'],
    ['999999', 999999, 'second'],
  ])('parses %s', (value, rate, period) => {
    expect(parseHookdeckDeliveryRate(String(value))).toEqual({ rate, period });
  });

  it.each([
    '',
    ' ',
    '0',
    '-1',
    '1.5',
    '1000000',
    '999999999999999999999',
    'Infinity',
    'NaN',
    '1e3',
    '01',
    '5/day',
    '8/concurrent',
    '5/second/minute',
  ])('rejects %j', (value) => {
    expect(parseHookdeckDeliveryRate(value)).toBeUndefined();
  });

  it('selects a kind override, default or no limit', () => {
    const kinds = 'github=10, piece:hubspot=60/minute';
    expect(hookdeckDeliveryRateFor('github', '2', kinds)).toEqual({ rate: 10, period: 'second' });
    expect(hookdeckDeliveryRateFor('piece:hubspot', '2', kinds)).toEqual({
      rate: 60,
      period: 'minute',
    });
    expect(hookdeckDeliveryRateFor('slack', '2', kinds)).toEqual({ rate: 2, period: 'second' });
    expect(hookdeckDeliveryRateFor('slack', undefined, kinds)).toBeUndefined();
    expect(hookdeckDeliveryRateFor('slack', undefined, undefined)).toBeUndefined();
    expect(hookdeckDeliveryRateFor('slack', '', '')).toBeUndefined();
  });

  it.each([
    'github=10,slack=0',
    'slack=0,github=10',
    'github=8/concurrent',
    'github=10,slack=8/concurrent',
    'slack=8/concurrent,github=10',
    'github=10,github=20',
    'github=10,',
    'github=10,bad kind=2',
    'github=10,slack==2',
    ' ',
    'secret-sentinel',
  ])('validates the whole override list without exposing %j', (value) => {
    expect(() => hookdeckDeliveryRateFor('github', '2', value)).toThrow(
      'OCMGR_HOOKDECK_CONNECTION_RATES must be unique kind=rate pairs with rates from 1 to 999999; see deploy/.env.example.',
    );
  });

  it('validates the default even when a kind override matches', () => {
    for (const value of ['0', ' ', '8/concurrent', 'secret-sentinel'])
      expect(() => hookdeckDeliveryRateFor('github', value, 'github=10')).toThrow(
        'OCMGR_HOOKDECK_CONNECTION_RATE must be an integer from 1 to 999999, optionally /second, /minute or /hour.',
      );
  });
});

describe('cell pacing (ADR 0058)', () => {
  it('parses the cell rate, including concurrent, and the group rates', () => {
    expect(hookdeckCellPacing('github', undefined, '3', 'github=10')).toBeUndefined();
    expect(hookdeckCellPacing('github', '20/concurrent', '3', 'github=10')).toEqual({
      cell: { rate: 20, period: 'concurrent' },
      group: { rate: 3, period: 'second' },
      own: { rate: 10, period: 'second' },
    });
    expect(hookdeckCellPacing('slack', '5', undefined, undefined)).toEqual({
      cell: { rate: 5, period: 'second' },
    });
  });

  it.each([
    ['0', '3', undefined, 'OCMGR_HOOKDECK_CELL_RATE must'],
    ['5/day', '3', undefined, 'OCMGR_HOOKDECK_CELL_RATE must'],
    ['secret-sentinel', '3', undefined, 'OCMGR_HOOKDECK_CELL_RATE must'],
    ['5', '8/concurrent', undefined, 'OCMGR_HOOKDECK_CONNECTION_RATE must'],
    ['5', undefined, 'github=2', 'OCMGR_HOOKDECK_CONNECTION_RATE is required'],
  ])('refuses cell %j with default %j and overrides %j', (cell, rate, rates, message) => {
    expect(() => hookdeckCellPacing('github', cell, rate, rates)).toThrow(message);
    try {
      hookdeckCellPacing('github', cell, rate, rates);
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-sentinel');
    }
  });

  it('keeps other overrides, sets or clears its own, and refuses unreadable policy', () => {
    const pacing = {
      cell: { rate: 10, period: 'second' as const },
      group: { rate: 5, period: 'second' as const },
      own: { rate: 1, period: 'minute' as const },
    };
    const existing = {
      rate: 99,
      period: 'hour',
      groups: {
        key: 'headers.other',
        rate: 1,
        rate_period: 'hour',
        overrides: {
          other: { rate: 2, rate_period: 'second' },
          mine: { rate: 7, rate_period: 'hour' },
        },
      },
    };
    expect(cellDeliveryPolicy(existing, pacing, 'mine')).toEqual({
      rate: 10,
      period: 'second',
      groups: {
        key: 'headers.x-ocmgr-connection',
        rate: 5,
        rate_period: 'second',
        overrides: {
          other: { rate: 2, rate_period: 'second' },
          mine: { rate: 1, rate_period: 'minute' },
        },
      },
    });
    expect(() =>
      cellDeliveryPolicy({ groups: { overrides: { other: { rate: 'fast' } } } }, pacing, 'mine'),
    ).toThrow('could not be read');
    const { own: _, ...plain } = pacing;
    expect(cellDeliveryPolicy(existing, plain, 'mine')).toEqual({
      rate: 10,
      period: 'second',
      groups: {
        key: 'headers.x-ocmgr-connection',
        rate: 5,
        rate_period: 'second',
        overrides: { other: { rate: 2, rate_period: 'second' } },
      },
    });
    expect(cellDeliveryPolicy(null, { cell: pacing.cell }, 'mine')).toEqual({
      rate: 10,
      period: 'second',
      groups: null,
    });
  });

  it('refuses more overrides than the gateway allows', () => {
    const overrides = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`c${i}`, { rate: 1, rate_period: 'second' }]),
    );
    const pacing = {
      cell: { rate: 10, period: 'second' as const },
      group: { rate: 5, period: 'second' as const },
    };
    expect(() =>
      cellDeliveryPolicy(
        { groups: { overrides } },
        { ...pacing, own: { rate: 1, period: 'hour' } },
        'new',
      ),
    ).toThrow(/100 per-connection rate overrides/);
    expect(() => cellDeliveryPolicy({ groups: { overrides } }, pacing, 'new')).not.toThrow();
  });

  it('sets token, connection header and receiver path, and leaves the body alone', () => {
    const run = (env: Record<string, string>, request: Record<string, unknown>) => {
      let handler: ((request: Record<string, unknown>, context: unknown) => unknown) | undefined;
      new Function('addHandler', 'process', CELL_TRANSFORMATION)(
        (_name: string, fn: typeof handler) => {
          handler = fn;
        },
        { env },
      );
      return handler?.(request, {}) as Record<string, unknown> & {
        headers: Record<string, string>;
      };
    };
    const body = '{"z":1,  "a":"é"}';
    const env = {
      TOKEN: 't'.repeat(64),
      CONNECTION: 'conn-1',
      RECEIVER_PATH: '/webhooks/github/conn-1',
    };
    const plain = run(
      { ...env, FORWARD_PATH: '0' },
      {
        headers: { 'x-ocmgr-gateway-token': 'forged', 'x-hub-signature-256': 'sig' },
        path: '/anything',
        body,
      },
    );
    expect(plain).toEqual({
      headers: {
        'x-ocmgr-gateway-token': env.TOKEN,
        'x-ocmgr-connection': 'conn-1',
        'x-hub-signature-256': 'sig',
      },
      path: '/webhooks/github/conn-1',
      body,
    });
    const forwarded = run(
      { ...env, RECEIVER_PATH: '/webhooks/circle/conn-1', FORWARD_PATH: '1' },
      { headers: {}, path: '/secret', body },
    );
    expect(forwarded.path).toBe('/webhooks/circle/conn-1/secret');
    for (const body of [
      '{\r\n  "n":1e2, "unicode":"\\u00e9"\r\n}\n',
      'a=x+y&a=x%20y&empty=',
      Buffer.from([0, 255, 0xc3, 0xa9, 13, 10]),
      Object.freeze({ z: 1, a: 'é' }),
      null,
    ]) {
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
        'x-hub-signature-256': 'original-signature',
      };
      const result = run({ ...env, FORWARD_PATH: '0' }, { headers: { ...headers }, body });
      expect(result.body).toBe(body);
      expect(result.headers).toMatchObject(headers);
    }
    // The handler must not even read or assign the payload; Hookdeck owns its wire representation.
    const unreadableBody = Object.defineProperty({ headers: {} }, 'body', {
      get: () => {
        throw new Error('body was read');
      },
      set: () => {
        throw new Error('body was assigned');
      },
    });
    expect(() => run({ ...env, FORWARD_PATH: '0' }, unreadableBody)).not.toThrow();
  });
});

describe('shared destination serialization', () => {
  it('refuses a competing workspace before reading, then preserves both overrides on retry', async () => {
    let locked = false;
    const tenant = async (_workspace: string, run: (tx: TenantTx) => Promise<unknown>) => {
      let acquired = false;
      try {
        return await run({
          execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
            expect(new PgDialect().sqlToQuery(query).sql).toBe(
              'select pg_catalog.pg_try_advisory_xact_lock(20261211, 58) as acquired',
            );
            acquired = !locked;
            if (acquired) locked = true;
            return { rows: [{ acquired }] };
          },
        } as unknown as TenantTx);
      } finally {
        if (acquired) locked = false;
      }
    };
    const db = { tenant } as unknown as TenantDb;
    let releaseRead = () => {};
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let enteredRead = () => {};
    const reading = new Promise<void>((resolve) => {
      enteredRead = resolve;
    });
    let destination: Record<string, unknown> | undefined;
    let failWrite = false;
    const api = vi.fn(async (_path: string, body?: Record<string, unknown>) => {
      expect(locked).toBe(true);
      if (body) {
        if (failWrite) throw new Error('remote write failed');
        destination = { id: 'cell', ...body };
        return destination;
      }
      if (_path === 'destinations/cell' && destination) return destination;
      enteredRead();
      await readGate;
      return { models: destination ? [{ id: 'cell', name: 'ocmgr-cell' }] : [] };
    });
    const pacing = {
      cell: { rate: 5, period: 'second' as const },
      group: { rate: 3, period: 'second' as const },
      own: { rate: 1, period: 'minute' as const },
    };
    const first = prepareCellDestination(db, 'workspace-a', api, 'https://cell.test', pacing, 'a');
    await reading;
    await expect(
      prepareCellDestination(db, 'workspace-b', api, 'https://cell.test', pacing, 'b'),
    ).rejects.toThrow('Cell gateway setup is already running');
    expect(api).toHaveBeenCalledTimes(1);
    releaseRead();
    await first;
    expect(locked).toBe(false);
    await prepareCellDestination(db, 'workspace-b', api, 'https://cell.test', pacing, 'b');
    expect(destination).toMatchObject({
      config: {
        delivery_policy: {
          groups: {
            overrides: {
              a: { rate: 1, rate_period: 'minute' },
              b: { rate: 1, rate_period: 'minute' },
            },
          },
        },
      },
    });
    failWrite = true;
    await expect(
      prepareCellDestination(db, 'workspace-a', api, 'https://cell.test', pacing, 'a'),
    ).rejects.toThrow('remote write failed');
    expect(locked).toBe(false);
    failWrite = false;
    await prepareCellDestination(db, 'workspace-a', api, 'https://cell.test', pacing, 'a');
  });
});

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const routeState = {
  url: 'https://hooks.test/e/source',
  receiverConnectionId: 'connection',
  receiverKind: 'github',
  connectionId: 'route',
  sourceId: 'source',
  destinationId: 'destination',
  sourceType: 'GITHUB',
  sourceAuthDigest: digest('provider-secret'),
};
// Frozen pre-#608 serialization: do not derive this fixture with the implementation.
const oldBinding = (active: string) =>
  digest(
    JSON.stringify([
      'connection',
      'github',
      'route',
      'source',
      'destination',
      'GITHUB',
      digest('provider-secret'),
      undefined,
      digest(active),
    ]),
  );

function preparedRoute(pending = false) {
  let stored: Record<string, string> = {
    webhook_secret: 'provider-secret',
    hookdeckDeliveryToken: 'a'.repeat(64),
    hookdeckState: JSON.stringify({
      ...routeState,
      ...(pending
        ? {
            pendingDeliveryToken: { token: 'b'.repeat(64), binding: oldBinding('a'.repeat(64)) },
          }
        : {}),
    }),
  };
  vi.spyOn(credentials, 'readCredentialsForUpdate').mockImplementation(async () => ({ ...stored }));
  const write = vi
    .spyOn(credentials, 'setCredentials')
    .mockImplementation(async (_tx, _id, next) => {
      stored = { ...next };
      return [];
    });
  vi.spyOn(audit, 'auditDecision').mockResolvedValue(undefined);
  const row = { id: 'connection', workspaceId: 'workspace', kind: 'github', config: {} };
  const tx = {
    select: () => ({ from: () => ({ where: async () => [row] }) }),
  } as unknown as TenantTx;
  const db = {
    tenant: async (_workspace: string, run: (tx: TenantTx) => Promise<unknown>) => run(tx),
  } as unknown as TenantDb;
  const source = { id: 'source', type: 'GITHUB', authenticated: true, url: routeState.url };
  let destination = {
    id: 'destination',
    type: 'HTTP',
    config: {
      url: 'https://cell.test/webhooks/github/connection',
      path_forwarding_disabled: true,
      http_method: 'POST',
      auth_type: 'API_KEY',
      auth: { key: 'x-ocmgr-gateway-token', api_key: 'a'.repeat(64), to: 'header' },
    },
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/connections/route'))
      return Response.json({ id: 'route', source, destination: { id: 'destination' } });
    if (path.endsWith('/destinations/destination')) {
      if (init?.body) destination = { ...destination, ...JSON.parse(String(init.body)) };
      return Response.json(destination);
    }
    throw new Error('Unexpected gateway request');
  });
  const options: WebhookOptions = {
    publicUrl: 'https://cell.test',
    apiKey: 'test-key',
    cellRate: '5',
    fetch: fetcher,
    connectorFor: () =>
      ({
        name: 'github',
        webhookSecretKey: 'webhook_secret',
        handleWebhook: async () => ({ fragments: [], activities: [] }),
        verifyWebhook: () => {},
      }) as unknown as Connector,
    credentialsFor: (_connector, values) => values,
  };
  return { db, options, fetcher, write, stored: () => stored };
}

describe('legacy routes and pending bindings', () => {
  it('refuses migration before remote or vault writes, preserving the URL and token on retry', async () => {
    const fixture = preparedRoute();
    const before = { ...fixture.stored() };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await prepareConnectionWebhook(
        fixture.db,
        'workspace',
        'connection',
        fixture.options,
      );
      expect(result).toMatchObject({ status: 'unavailable', url: routeState.url });
      expect(result.hint).toContain('not supported safely');
    }
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.write).not.toHaveBeenCalled();
    expect(fixture.stored()).toEqual(before);
  });

  it.each([false, true])(
    'finishes an old pending candidate with cell pacing enabled (explicit=%s)',
    async (explicit) => {
      const fixture = preparedRoute(true);
      expect(
        trustedGatewayDelivery(
          { 'x-ocmgr-gateway-token': 'b'.repeat(64) },
          fixture.stored(),
          'connection',
        ),
      ).toBe(true);
      const result = await prepareConnectionWebhook(fixture.db, 'workspace', 'connection', {
        ...fixture.options,
        ...(explicit ? { rotateDeliveryToken: true } : {}),
      });
      expect(result).toMatchObject({
        status: 'ready',
        deliveryTokenRotation: 'complete',
        url: routeState.url,
      });
      expect(fixture.stored().hookdeckDeliveryToken).toBe('b'.repeat(64));
      expect(JSON.parse(fixture.stored().hookdeckState ?? '{}')).not.toHaveProperty(
        'pendingDeliveryToken',
      );
      const writes = fixture.fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT');
      expect(writes.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/2026-09-01/destinations/destination',
      ]);
    },
  );

  it('binds a new candidate to its cell mode and transformation after JSON round trips', () => {
    const active = 'a'.repeat(64),
      pending = 'b'.repeat(64);
    const binding = digest(
      JSON.stringify([
        'connection',
        'github',
        'route',
        'source',
        'destination',
        'GITHUB',
        digest('provider-secret'),
        undefined,
        'cell',
        'transform',
        digest(active),
      ]),
    );
    const stored = (extra: Record<string, unknown>) => ({
      hookdeckDeliveryToken: active,
      hookdeckState: JSON.stringify({
        ...routeState,
        mode: 'cell',
        transformationId: 'transform',
        pendingDeliveryToken: { token: pending, binding },
        ...extra,
      }),
    });
    const headers = { 'x-ocmgr-gateway-token': pending };
    expect(trustedGatewayDelivery(headers, stored({}), 'connection')).toBe(true);
    expect(
      trustedGatewayDelivery(headers, stored({ transformationId: 'other' }), 'connection'),
    ).toBe(false);
    expect(trustedGatewayDelivery(headers, stored({ mode: undefined }), 'connection')).toBe(false);
    expect(
      trustedGatewayDelivery(headers, stored({ transformationId: undefined }), 'connection'),
    ).toBe(false);
  });
});
