import { createHmac } from 'node:crypto';
import type { TenantDb } from '@ocmgr/db';
import { IntakeUnavailableError } from '@ocmgr/engine';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { readWebhookBody, WEBHOOK_BODY_TIMEOUT_MS } from '../src/body.js';
import type { ApiEnv } from '../src/principal.js';
import { rateLimited } from '../src/principal.js';
import {
  trackWebhookWork,
  verifiedWebhook,
  WEBHOOK_QUEUE_BYTES,
  type WebhookLimits,
  webhookIngress,
  webhookLimits,
} from '../src/rate-limit.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const id = '00000000-0000-4000-8000-000000000001';

it.each([
  `/webhooks/generic/${id}`,
  `/webhooks/generic/${id}/secret/waitlist`,
  `/webhooks/piece/${id}/secret`,
  `/webhooks/github/${id}`,
  `/webhooks/circle/${id}/secret`,
  '/webhooks/github/app',
  '/webhooks/slack/app',
  '/webhooks/hubspot/app',
])('bounds body reads before database access: %s', async (path) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.stubEnv('OCMGR_AUTH_SECRET', 'test-auth-secret-of-at-least-32-characters');
  vi.stubEnv('OCMGR_HUBSPOT_APP_ID', '1');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_ID', 'client');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_SECRET', 'secret');
  const tenant = vi.fn();
  const sweeper = vi.fn();
  const keyResolution = vi.fn();
  const app = createApp({
    db: { tenant, sweeper, keyResolution } as unknown as TenantDb,
    githubInstanceApp: {
      appId: '1',
      slug: 'test',
      pem: 'unused',
      grantKey: Buffer.alloc(32),
      webhookSecret: 'secret',
      clientId: 'client',
      clientSecret: 'secret',
    },
    slackInstanceApp: {
      appId: 'A1',
      clientId: 'client',
      clientSecret: 'secret',
      signingSecret: 'secret',
      grantKey: Buffer.alloc(32),
    },
  });
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const pending = app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      body: new ReadableStream({ cancel }),
      duplex: 'half',
    } as RequestInit),
  );
  // The intake deadline (#488) ends the read before the 12-second body timeout:
  // 6 s by default and 2.5 s for Slack, less the response margin.
  const expiresMs = path.startsWith('/webhooks/slack/') ? 2400 : 5900;
  expect(expiresMs).toBeLessThan(WEBHOOK_BODY_TIMEOUT_MS);
  await vi.advanceTimersByTimeAsync(expiresMs - 1);
  expect(tenant).not.toHaveBeenCalled();
  expect(sweeper).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('5');
  expect(cancel).toHaveBeenCalledOnce();
  expect(tenant).not.toHaveBeenCalled();
  expect(sweeper).not.toHaveBeenCalled();
  expect(keyResolution).not.toHaveBeenCalled();
});

const LIMITS: WebhookLimits = {
  receiving: 10,
  receivingPerClient: 2,
  databaseSlots: 3,
  databaseWaitMs: 5_000,
  queue: 8,
};

function ingress(limits: WebhookLimits = LIMITS) {
  const app = new Hono<ApiEnv>();
  const gates: (() => void)[] = [];
  const entered = vi.fn();
  app.onError((error, c) =>
    c.json({}, rateLimited(error) ? 429 : error instanceof IntakeUnavailableError ? 503 : 500),
  );
  app.use('*', async (c, next) => {
    c.set('clientIp', c.req.header('test-ip') ?? '192.0.2.1');
    await next();
  });
  app.use('*', webhookIngress({ limit: 10, intervalSeconds: 3600 }, limits));
  app.post('*', async (c) => {
    if (c.req.header('db'))
      await c.get('webhookDatabase')?.(Number(c.req.header('retained-bytes') ?? 0));
    if (c.req.header('verified')) verifiedWebhook(c);
    entered();
    if (c.req.header('hold')) await new Promise<void>((resolve) => gates.push(resolve));
    return c.body(null, c.req.header('verified') ? 202 : 401);
  });
  const request = (
    path: string,
    ip: string,
    verified = false,
    hold = false,
    db = false,
    retainedBytes = 0,
  ) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'test-ip': ip,
        ...(verified ? { verified: '1' } : {}),
        ...(hold ? { hold: '1' } : {}),
        ...(db ? { db: '1', 'retained-bytes': String(retainedBytes) } : {}),
      },
    });
  return { request, gates, entered };
}

it('charges unsigned deliveries only to their client budget', async () => {
  const { request } = ingress();
  for (let n = 0; n < 100; n++)
    expect((await request(`/webhooks/generic/${id}`, '192.0.2.1')).status).toBe(401);
  expect((await request(`/webhooks/generic/${id}`, '192.0.2.1')).status).toBe(429);
  expect((await request(`/webhooks/generic/${id}`, '192.0.2.2', true)).status).toBe(202);
});

it('gives verified deliveries their client token back', async () => {
  // The client bucket is ten times the API limit: 100 here.
  const { request } = ingress();
  for (let n = 0; n < 200; n++)
    expect((await request('/webhooks/github/app', '192.0.2.1', true)).status).toBe(202);
  for (let n = 0; n < 100; n++)
    expect((await request(`/webhooks/generic/${id}`, '192.0.2.1')).status).toBe(401);
  expect((await request(`/webhooks/generic/${id}`, '192.0.2.1')).status).toBe(429);
});

it('charges no shared budget on provider-signed app routes', async () => {
  const { request } = ingress();
  for (const ip of ['192.0.2.1', '192.0.2.2'])
    for (let n = 0; n < 100; n++)
      expect((await request('/webhooks/github/app', ip, true)).status).toBe(202);
});

it('releases a client receiving slot once the body has arrived', async () => {
  const { request, gates } = ingress();
  const holding = Array.from({ length: LIMITS.receivingPerClient }, (_, i) =>
    request(`/webhooks/github/${i}`, '192.0.2.1', true, true, true),
  );
  await vi.waitFor(() => expect(gates).toHaveLength(LIMITS.receivingPerClient));
  // Both earlier requests now hold database work, not receiving slots.
  expect((await request('/webhooks/slack/app', '192.0.2.1', true, false, true)).status).toBe(202);
  for (const release of gates) release();
  await Promise.all(holding);
});

it('sizes default database slots from the API pool', () => {
  expect(webhookLimits({}).databaseSlots).toBe(8);
  expect(webhookLimits({ OCMGR_DB_POOL_SIZE: '2' }).databaseSlots).toBe(1);
  expect(
    webhookLimits({ OCMGR_DB_POOL_SIZE: '4', OCMGR_WEBHOOK_DB_SLOTS: '9' }).databaseSlots,
  ).toBe(3);
  expect(webhookLimits({ OCMGR_DB_POOL_SIZE: '20' }).databaseSlots).toBe(18);
  expect(webhookLimits({ OCMGR_DB_POOL_SIZE: '4' }).databaseSlots).toBe(2);
  expect(webhookLimits({ OCMGR_WEBHOOK_DB_SLOTS: '3' }).databaseSlots).toBe(3);
  expect(webhookLimits({}).databaseSlots).toBeLessThan(10);
  expect(
    webhookLimits({
      OCMGR_WEBHOOK_RECEIVING: '128',
      OCMGR_WEBHOOK_RECEIVING_PER_CLIENT: '16',
      OCMGR_WEBHOOK_DB_WAIT_MS: '2500',
      OCMGR_WEBHOOK_QUEUE: '64',
    }),
  ).toMatchObject({ receiving: 128, receivingPerClient: 16, databaseWaitMs: 2500, queue: 64 });
  expect(webhookLimits({ OCMGR_WEBHOOK_RECEIVING: 'zero' }).receiving).toBe(64);
  // Inside GitHub's 10-second delivery timeout.
  expect(webhookLimits({}).databaseWaitMs).toBe(1_000);
});

it('limits queued body allocations and releases the byte budget on handoff', async () => {
  const { request, gates } = ingress({ ...LIMITS, databaseSlots: 1 });
  const send = (hold: boolean, bytes: number) =>
    request('/webhooks/slack/app', '192.0.2.1', true, hold, true, bytes);
  const active = send(true, 1);
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  const queued = send(true, WEBHOOK_QUEUE_BYTES);
  expect((await send(false, 1)).status).toBe(429);
  gates[0]?.();
  await active;
  await vi.waitFor(() => expect(gates).toHaveLength(2));
  const next = send(false, WEBHOOK_QUEUE_BYTES);
  gates[1]?.();
  expect((await queued).status).toBe(202);
  expect((await next).status).toBe(202);
});

it('bounds webhook database work below the default API pool size', async () => {
  const { request, gates, entered } = ingress();
  const holding = Array.from({ length: LIMITS.databaseSlots }, (_, i) =>
    request(`/webhooks/github/${i}`, `192.0.2.${i + 1}`, false, true, true),
  );
  await vi.waitFor(() => expect(gates).toHaveLength(LIMITS.databaseSlots));
  // An arrived request waits for a database slot rather than taking another connection.
  const waiting = request('/webhooks/slack/app', '192.0.2.99', true, false, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(entered).toHaveBeenCalledTimes(LIMITS.databaseSlots);
  gates[0]?.();
  expect((await waiting).status).toBe(202);
  for (const release of gates) release();
  await Promise.all(holding);
});

it('refuses a request that cannot get a database slot in time', async () => {
  const { request, gates } = ingress();
  const holding = Array.from({ length: LIMITS.databaseSlots }, (_, i) =>
    request(`/webhooks/github/${i}`, `192.0.2.${i + 1}`, false, true, true),
  );
  await vi.waitFor(() => expect(gates).toHaveLength(LIMITS.databaseSlots));
  vi.useFakeTimers();
  // GitHub's 6-second intake deadline outlasts the 5-second slot wait.
  const waiting = request('/webhooks/github/app', '192.0.2.99', true, false, true);
  await vi.advanceTimersByTimeAsync(LIMITS.databaseWaitMs);
  expect((await waiting).status).toBe(429);
  vi.useRealTimers();
  for (const release of gates) release();
  await Promise.all(holding);
  // The expired waiter left no slot behind.
  expect((await request('/webhooks/slack/app', '192.0.2.99', true, false, true)).status).toBe(202);
});

it('ends a slot wait at the intake deadline with 503, not 429', async () => {
  const { request, gates } = ingress();
  const holding = Array.from({ length: LIMITS.databaseSlots }, (_, i) =>
    request(`/webhooks/github/${i}`, `192.0.2.${i + 1}`, false, true, true),
  );
  await vi.waitFor(() => expect(gates).toHaveLength(LIMITS.databaseSlots));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  // Slack's 2.5-second deadline is shorter than the 5-second slot wait: the wait
  // stops early enough to leave a database attempt, and the answer is retryable.
  const waiting = request('/webhooks/slack/app', '192.0.2.99', true, false, true);
  await vi.advanceTimersByTimeAsync(2300 - 1);
  let settled = false;
  void Promise.resolve(waiting).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect((await waiting).status).toBe(503);
  vi.useRealTimers();
  for (const release of gates) release();
  await Promise.all(holding);
  expect((await request('/webhooks/slack/app', '192.0.2.99', true, false, true)).status).toBe(202);
});

it.each([1, 2])(
  'refuses a body finishing at expiry without retaining a slot (%i slots)',
  async (databaseSlots) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    vi.stubEnv('OCMGR_INTAKE_DB_RETRY_MS', '8000');
    const app = new Hono<ApiEnv>();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    app.onError((error, c) =>
      c.json({}, rateLimited(error) ? 429 : error instanceof IntakeUnavailableError ? 503 : 500),
    );
    app.use('*', webhookIngress(undefined, { ...LIMITS, databaseSlots }));
    app.post('*', async (c) => {
      await readWebhookBody(c, 1024);
      if (c.req.header('hold')) await held;
      return c.body(null, 202);
    });
    const holding = app.request('/webhooks/github/app', {
      method: 'POST',
      body: '{}',
      headers: { hold: '1' },
    });
    await vi.advanceTimersByTimeAsync(0);
    // Register the body arrival first, so it completes at the default deadline
    // before the deadline timer gets its turn. The holder has a longer budget.
    vi.stubEnv('OCMGR_INTAKE_DB_RETRY_MS', '6000');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(Uint8Array.of(65));
          controller.close();
        }, 5900);
      },
    });
    const expiring = app.request('/webhooks/github/app', {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit);
    await vi.advanceTimersByTimeAsync(5900);
    expect((await expiring).status).toBe(503);
    release();
    expect((await holding).status).toBe(202);
    await vi.advanceTimersByTimeAsync(1);
    const next = app.request('/webhooks/github/app', { method: 'POST', body: '{}' });
    await vi.advanceTimersByTimeAsync(LIMITS.databaseWaitMs);
    expect((await next).status).toBe(202);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('bounds arriving webhook requests per client without blocking other clients', async () => {
  const { request, gates } = ingress();
  const holding = Array.from({ length: LIMITS.receivingPerClient }, (_, i) =>
    request(`/webhooks/github/${i}`, '192.0.2.1', false, true),
  );
  await vi.waitFor(() => expect(gates).toHaveLength(LIMITS.receivingPerClient));
  expect((await request('/webhooks/slack/app', '192.0.2.1', true)).status).toBe(429);
  expect((await request('/webhooks/slack/app', '192.0.2.2', true)).status).toBe(202);
  for (const release of gates) release();
  await Promise.all(holding);
  expect((await request('/webhooks/slack/app', '192.0.2.1', true)).status).toBe(202);
});

it('keeps provider-signed instance-app deliveries out of connection budgets', async () => {
  const sweeper = vi.fn();
  const now = new Date('2026-12-06T12:00:00Z');
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const app = createApp({
    db: { sweeper } as unknown as TenantDb,
    rateLimit: { limit: 1, intervalSeconds: 3600 },
    trustProxy: parseTrustProxy('1'),
    now: () => now,
    githubInstanceApp: {
      appId: '1',
      slug: 'test',
      pem: 'unused',
      grantKey: Buffer.alloc(32),
      webhookSecret: 'secret',
      clientId: 'client',
      clientSecret: 'secret',
    },
    slackInstanceApp: {
      appId: 'A1',
      clientId: 'client',
      clientSecret: 'secret',
      signingSecret: 'secret',
      grantKey: Buffer.alloc(32),
    },
  });
  const github = (ip: string, verified: boolean) =>
    app.request('/webhooks/github/app', {
      method: 'POST',
      body: '{}',
      headers: {
        'x-forwarded-for': ip,
        ...(verified
          ? {
              'x-hub-signature-256': `sha256=${createHmac('sha256', 'secret').update('{}').digest('hex')}`,
            }
          : {}),
      },
    });
  for (let n = 0; n < 10; n++) expect((await github('192.0.2.1', false)).status).toBe(401);
  for (let n = 0; n < 10; n++) expect((await github('192.0.2.2', true)).status).toBe(202);
  expect((await github('192.0.2.3', true)).status).toBe(202);
  const raw = JSON.stringify({ type: 'url_verification', challenge: 'ready' });
  const slack = await app.request('/webhooks/slack/app', {
    method: 'POST',
    body: raw,
    headers: {
      'x-forwarded-for': '192.0.2.3',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': `v0=${createHmac('sha256', 'secret').update(`v0:${timestamp}:${raw}`).digest('hex')}`,
    },
  });
  expect(slack.status).toBe(200);
  expect(await slack.json()).toEqual({ challenge: 'ready' });
  expect(sweeper).not.toHaveBeenCalled();
});

it.each([
  `/webhooks/generic/${id}`,
  `/webhooks/generic/${id}/secret/waitlist`,
  `/webhooks/piece/${id}/secret`,
  `/webhooks/github/${id}`,
])('refuses excess body bytes before database access: %s', async (path) => {
  const tenant = vi.fn();
  const sweeper = vi.fn();
  const app = createApp({ db: { tenant, sweeper } as unknown as TenantDb, maxBodyBytes: 16 });
  const response = await app.request(path, { method: 'POST', body: 'a'.repeat(17) });
  expect(response.status).toBe(413);
  expect(tenant).not.toHaveBeenCalled();
  expect(sweeper).not.toHaveBeenCalled();
});

it('uses a canonical connection key after verification', async () => {
  const app = new Hono<ApiEnv>();
  app.onError((error, c) =>
    c.json({}, rateLimited(error) ? 429 : error instanceof IntakeUnavailableError ? 503 : 500),
  );
  app.use('*', async (c, next) => {
    c.set('clientIp', c.req.header('test-ip') ?? '192.0.2.1');
    await next();
  });
  app.use('*', webhookIngress({ limit: 1, intervalSeconds: 3600 }));
  app.post('/webhooks/:kind/:connection', (c) => {
    verifiedWebhook(c);
    return c.body(null, 202);
  });
  for (let i = 0; i < 10; i++)
    expect((await app.request(`/webhooks/generic/${id}`, { method: 'POST' })).status).toBe(202);
  const response = await app.request(`/webhooks/%67eneric/${id.replaceAll('-', '%2D')}`, {
    method: 'POST',
    headers: { 'test-ip': '192.0.2.2' },
  });
  expect(response.status).toBe(429);
});

it('keeps background receipt-health writes within client admission', async () => {
  const app = new Hono<ApiEnv>();
  const finish: (() => void)[] = [];
  app.onError((error, c) =>
    c.json({}, rateLimited(error) ? 429 : error instanceof IntakeUnavailableError ? 503 : 500),
  );
  app.use('*', webhookIngress(undefined, LIMITS));
  app.post('/webhooks/generic/:connection', (c) => {
    trackWebhookWork(c, new Promise<void>((resolve) => finish.push(resolve)));
    return c.body(null, 404);
  });
  const request = () => app.request(`/webhooks/generic/${id}`, { method: 'POST' });
  for (let i = 0; i < LIMITS.receivingPerClient; i++) expect((await request()).status).toBe(404);
  expect((await request()).status).toBe(429);
  finish[0]?.();
  await vi.waitFor(async () => expect((await request()).status).toBe(404));
  for (const done of finish) done();
});
