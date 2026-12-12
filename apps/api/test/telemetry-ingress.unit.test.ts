import { installRegistry } from '@ocmgr/telemetry';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import type { ApiEnv } from '../src/principal.js';
import { isIngressPath, recordIngressRefusal, webhookIngress } from '../src/rate-limit.js';

it.each([
  ['client_inflight', 64, 8, false],
  ['global_inflight', 2, 2, true],
] as const)(
  'counts %s exactly once with no connection labels',
  async (reason, limit, slots, distinct) => {
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    const app = new Hono<ApiEnv>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    app.onError((error, c) => {
      recordIngressRefusal(error);
      return c.json({}, 429);
    });
    app.use('/webhooks/*', webhookIngress({ limit, intervalSeconds: 60 }));
    app.post('/webhooks/generic/:connection', async (c) => {
      entered++;
      await gate;
      return c.json({});
    });
    const pending: (Response | Promise<Response>)[] = [];
    try {
      for (let i = 0; i < slots; i++)
        pending.push(
          app.request(`/webhooks/generic/${distinct ? i : 'PRIVATE_CANARY'}`, { method: 'POST' }),
        );
      await vi.waitFor(() => expect(entered).toBe(slots));
      expect(
        (await app.request('/webhooks/generic/PRIVATE_CANARY', { method: 'POST' })).status,
      ).toBe(429);
      expect(record.mock.calls).toEqual([['datum.webhook.refusals', 1, { reason }]]);
    } finally {
      release();
      await Promise.all(pending);
      reset();
    }
  },
);

it('counts a full database-slot queue as database_busy', async () => {
  const record = vi.fn();
  const reset = installRegistry({ record, observe: () => () => {} });
  const app = new Hono<ApiEnv>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = 0;
  app.onError((error, c) => {
    recordIngressRefusal(error);
    return c.json({}, 429);
  });
  app.use(
    '/webhooks/*',
    webhookIngress(
      { limit: 64, intervalSeconds: 60 },
      {
        receiving: 64,
        receivingPerClient: 8,
        databaseSlots: 1,
        databaseWaitMs: 60_000,
        queue: 0,
      },
    ),
  );
  app.post('/webhooks/generic/:connection', async (c) => {
    await c.get('webhookDatabase')?.(0);
    entered++;
    await gate;
    return c.json({});
  });
  const held = app.request('/webhooks/generic/a', { method: 'POST' });
  try {
    await vi.waitFor(() => expect(entered).toBe(1));
    expect((await app.request('/webhooks/generic/b', { method: 'POST' })).status).toBe(429);
    expect(record.mock.calls).toEqual([['datum.webhook.refusals', 1, { reason: 'database_busy' }]]);
  } finally {
    release();
    await held;
    reset();
  }
});

it('counts token-bucket refusals and recognises push error paths', async () => {
  const record = vi.fn();
  const reset = installRegistry({ record, observe: () => () => {} });
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    recordIngressRefusal(error);
    return c.json({}, 429);
  });
  app.use('/webhooks/*', webhookIngress({ limit: 1, intervalSeconds: 3600 }));
  app.post('/webhooks/generic/:connection', (c) => c.json({}));
  try {
    for (let i = 0; i < 11; i++)
      await app.request('/webhooks/generic/PRIVATE_CANARY', { method: 'POST' });
    expect(record.mock.calls).toEqual([['datum.webhook.refusals', 1, { reason: 'rate_limited' }]]);
    expect(isIngressPath('/v1/sources/private/push')).toBe(true);
    expect(isIngressPath('/community/v1/source/private/user')).toBe(true);
    expect(isIngressPath('/v1/members')).toBe(false);
    expect(isIngressPath('/community/v1/tags')).toBe(false);
    expect(isIngressPath('/api/v2/contacts')).toBe(false);
  } finally {
    reset();
  }
});
