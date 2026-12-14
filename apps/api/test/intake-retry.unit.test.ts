import { currentIntakeDeadline, intakeRetry } from '@ocmgr/engine';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readBodyBytes, readWebhookBody } from '../src/body.js';
import { retryAfterSeconds, toApiError } from '../src/errors.js';
import { type ApiEnv, rateLimited } from '../src/principal.js';
import { webhookIngress } from '../src/rate-limit.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
function httpApp() {
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    const api = toApiError(error);
    const after = retryAfterSeconds(api);
    if (after) c.header('Retry-After', String(after));
    return c.json(api.body, api.status);
  });
  app.use('/webhooks/*', webhookIngress());
  return app;
}
describe('database failures outside intake', () => {
  const lostSession = () =>
    new Error('Failed query: rollback\nparams: ', {
      cause: new Error('Client has encountered a connection error and is not queryable'),
    });
  it.each([
    ['a lost session reported as a failed rollback', lostSession()],
    ['an exhausted pool checkout', new Error('timeout exceeded when trying to connect')],
    ['a reset socket', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['an administrator shutdown', Object.assign(new Error('terminating'), { code: '57P01' })],
    ['a write after failover', Object.assign(new Error('read-only'), { code: '25006' })],
    ['too many connections', Object.assign(new Error('too many'), { code: '53300' })],
    ['a statement timeout', Object.assign(new Error('canceling'), { code: '57014' })],
  ])('answers %s with 503 and Retry-After', async (_name, error) => {
    const app = httpApp();
    app.post('/v1/things', () => {
      throw error;
    });
    const response = await app.request('/v1/things', { method: 'POST' });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await response.json()).toMatchObject({ error: { code: 'DATABASE' } });
  });
  it('keeps a bug a 500, and a missing migration a 503 with no retry delay', async () => {
    const app = httpApp();
    app.post('/v1/bug', () => {
      throw new Error('Failed query: select 1');
    });
    app.post('/v1/missing', () => {
      throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
    });
    const bug = await app.request('/v1/bug', { method: 'POST' });
    expect(bug.status).toBe(500);
    expect(bug.headers.get('retry-after')).toBeNull();
    const missing = await app.request('/v1/missing', { method: 'POST' });
    expect(missing.status).toBe(503);
    expect(missing.headers.get('retry-after')).toBeNull();
  });
});
describe('retrying HTTP intake', () => {
  it.each([
    ['github', '6000', 5900],
    ['generic', '999999', 7900],
    ['slack', '6000', 2400],
    ['slack', '0', 2400],
  ])(
    'bounds %s admission, slot waiting and retries together (setting %s)',
    async (kind, configured, workMs) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
      vi.stubEnv('OCMGR_INTAKE_DB_RETRY_MS', configured);
      const app = httpApp();
      let tries = 0;
      app.post('/webhooks/:kind/:connection', async (c) => {
        // Model #485's slot wait with the shared cap, then enter the ordinary retry helper.
        await new Promise((resolve) =>
          setTimeout(resolve, currentIntakeDeadline()?.slotWaitMs(10_000)),
        );
        await intakeRetry()(async () => {
          tries++;
          throw new Error('Connection terminated');
        });
        return c.body(null, 202);
      });
      const pending = app.request(`/webhooks/${kind}/one`, { method: 'POST' });
      await vi.advanceTimersByTimeAsync(workMs);
      const response = await pending;
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('5');
      const count = tries;
      await vi.advanceTimersByTimeAsync(10000);
      expect(tries).toBe(count);
    },
  );
  it('expires a stalled body and cancels it without retaining admission', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const cancel = vi.fn();
    const app = httpApp();
    app.post('/webhooks/generic/:connection', async (c) => {
      await readBodyBytes(c, 1024);
      return c.body(null, 202);
    });
    const stream = new ReadableStream({ cancel });
    const pending = app.request('/webhooks/generic/one', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit);
    await vi.advanceTimersByTimeAsync(5900);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(cancel).toHaveBeenCalledOnce();
    expect(
      (await app.request('/webhooks/generic/one', { method: 'POST', body: '{}' })).status,
    ).toBe(202);
  });

  it('exhaustion renders 503 with Retry-After, never 500', async () => {
    const app = new Hono<ApiEnv>();
    app.onError((error, c) => {
      const api = toApiError(error);
      const after = retryAfterSeconds(api);
      if (after) c.header('Retry-After', String(after));
      return c.json(api.body, api.status);
    });
    app.post('/push', async (c) => {
      await intakeRetry({ budgetMs: 0 })(async () => {
        throw Object.assign(new Error('private SQL'), { code: '25006' });
      });
      return c.json({ ok: true });
    });
    const response = await app.request('/push', { method: 'POST' });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(await response.text()).not.toContain('private SQL');
  });
  it('holds database admission during backoff and releases each slot after retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    const app = new Hono<ApiEnv>();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sleeping = vi.fn();
    const attempt = vi.fn();
    app.use(
      '/webhooks/*',
      webhookIngress(undefined, {
        receiving: 64,
        receivingPerClient: 8,
        databaseSlots: 2,
        databaseWaitMs: 1000,
        queue: 0,
      }),
    );
    app.onError((error, c) => {
      if (rateLimited(error)) return c.json({}, 429);
      const api = toApiError(error);
      return c.json(api.body, api.status);
    });
    app.post('/webhooks/generic/:connection', async (c) => {
      await readWebhookBody(c, 1024);
      if (c.req.param('connection') === 'other') return c.json({}, 202);
      let first = true;
      await intakeRetry({
        sleep: async () => {
          sleeping();
          await held;
        },
      })(async () => {
        attempt();
        if (first) {
          first = false;
          throw new Error('Connection terminated');
        }
      });
      return c.json({}, 202);
    });
    const send = (connection: string) =>
      app.request(`/webhooks/generic/${connection}`, { method: 'POST', body: '{}' });
    const first = send('one');
    await vi.advanceTimersByTimeAsync(0);
    expect(sleeping).toHaveBeenCalledTimes(1);
    // Backoff retains one database slot, while another delivery can use the spare.
    expect((await send('other')).status).toBe(202);
    const second = send('one');
    await vi.advanceTimersByTimeAsync(0);
    expect(sleeping).toHaveBeenCalledTimes(2);
    expect(attempt).toHaveBeenCalledTimes(2);
    // Both bodies have finished: this refusal must be database admission, not
    // the per-client receiving limit. Unknown errors cannot masquerade as 429.
    expect((await send('other')).status).toBe(429);
    release();
    expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([202, 202]);
    expect(attempt).toHaveBeenCalledTimes(4);
    // Reuse both slots concurrently; leaking either one would refuse a request.
    expect((await Promise.all([send('one'), send('one')])).map((r) => r.status)).toEqual([
      202, 202,
    ]);
    expect(attempt).toHaveBeenCalledTimes(8);
    expect(vi.getTimerCount()).toBe(0);
  });
});
