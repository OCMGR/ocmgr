import { IntakeDeadline, IntakeUnavailableError, withIntakeDeadline } from '@ocmgr/engine';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { currentDatabaseDeadline } from '../../../packages/db/src/deadline.js';
import { toApiError } from '../src/errors.js';
import { githubRecoveryMiddleware, githubRecoveryNotifier } from '../src/github-recovery.js';

describe('GitHub intake recovery trigger', () => {
  it.each([200, 202, 400, 401, 403, 404, 413, 429])('does not mark HTTP %s', async (status) => {
    const enqueue = vi.fn(async () => {});
    const app = new Hono();
    app.use('*', githubRecoveryMiddleware(githubRecoveryNotifier(enqueue)));
    app.post('/webhooks/github/app', () => new Response(null, { status }));
    await app.request('/webhooks/github/app', { method: 'POST' });
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each([
    '/webhooks/github/app',
    '/webhooks/github/connection',
    '/webhooks/github/connection/secret',
  ])('marks a 5xx on %s without waiting for the writer', async (path) => {
    const enqueue = vi.fn(() => new Promise<void>(() => {}));
    const app = new Hono();
    app.use('*', githubRecoveryMiddleware(githubRecoveryNotifier(enqueue)));
    app.post(path, () => new Response(null, { status: 500 }));
    expect((await app.request(path, { method: 'POST' })).status).toBe(500);
    expect(enqueue).toHaveBeenCalledOnce();
  });
  it('observes the rendered IntakeUnavailableError and ignores other routes/methods', async () => {
    const enqueue = vi.fn(async () => {});
    const app = new Hono();
    app.onError((err) => new Response(null, { status: toApiError(err).status }));
    app.use('*', githubRecoveryMiddleware(githubRecoveryNotifier(enqueue)));
    app.all('*', () => {
      throw new IntakeUnavailableError();
    });
    await app.request('/webhooks/slack/app', { method: 'POST' });
    await app.request('/webhooks/github/app');
    expect(enqueue).not.toHaveBeenCalled();
    expect((await app.request('/webhooks/github/app', { method: 'POST' })).status).toBe(503);
    expect(enqueue).toHaveBeenCalledOnce();
  });
  it('writes outside the exhausted intake deadline', async () => {
    let observed: unknown = 'not called';
    const enqueue = vi.fn(async (_failedAt: string) => {
      observed = currentDatabaseDeadline();
    });
    const app = new Hono();
    app.onError((error) => new Response(null, { status: toApiError(error).status }));
    app.use('*', githubRecoveryMiddleware(githubRecoveryNotifier(enqueue)));
    app.use('*', (_c, next) => withIntakeDeadline(new IntakeDeadline(1), next));
    app.post('/webhooks/github/app', async () => new Promise<Response>(() => {}));
    expect((await app.request('/webhooks/github/app', { method: 'POST' })).status).toBe(503);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(observed).toBeUndefined();
  });
  it('coalesces failures, retries the durable write across an outage, then throttles for five minutes', async () => {
    let now = Date.parse('2026-12-06T12:00:00Z');
    const failedAt = new Date(now).toISOString();
    const enqueue = vi.fn(async (_failedAt: string) => {
      if (enqueue.mock.calls.length < 6) throw new Error('database down');
    });
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const notify = githubRecoveryNotifier(enqueue, { now: () => now, sleep });
    const first = notify();
    expect(notify()).toBe(first);
    await first;
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000, 8000, 16000]);
    expect(enqueue).toHaveBeenCalledTimes(6);
    expect(enqueue.mock.calls.every(([at]) => at === failedAt)).toBe(true);
    await notify();
    expect(enqueue).toHaveBeenCalledTimes(6);
    now += 300_000;
    await notify();
    expect(enqueue).toHaveBeenCalledTimes(7);
  });
  it('bounds failed marker writes and warns once, leaving the hourly safety pass', async () => {
    const enqueue = vi.fn(async () => {
      throw new Error('database down');
    });
    const warn = vi.fn();
    const notify = githubRecoveryNotifier(enqueue, { sleep: async () => {}, warn });
    await notify();
    await notify();
    expect(enqueue).toHaveBeenCalledTimes(6);
    expect(warn).toHaveBeenCalledOnce();
  });
});
