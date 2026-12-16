import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/errors.js';
import { withCachedWebhookConnection } from '../src/webhook-connection-cache.js';

afterEach(() => vi.unstubAllEnvs());
it('shares a 1,000 entry LRU bound across generic and native connections', async () => {
  const owner = {};
  const load = vi.fn(async () => ({}));
  const receive = async (value: object) => value;
  const use = (key: string) => withCachedWebhookConnection(owner, key, load, receive);
  for (let i = 0; i < 1000; i++) await use(`${i % 2 ? 'github' : 'generic'}:${i}`);
  await use('generic:0'); // touch oldest
  await use('generic:1000');
  load.mockClear();
  await use('generic:0');
  expect(load).not.toHaveBeenCalled();
  await use('github:1');
  expect(load).toHaveBeenCalledOnce();
});
it('does not cache misses or share credentials between server instances', async () => {
  const owner = {};
  const missing = vi.fn(async () => {
    throw new ApiError('NOT_FOUND', 'missing');
  });
  for (let i = 0; i < 2; i++)
    await expect(
      withCachedWebhookConnection(owner, 'id', missing, async (value) => value),
    ).rejects.toThrow('missing');
  expect(missing).toHaveBeenCalledTimes(2);
  const load = vi.fn(async () => ({}));
  await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
  await withCachedWebhookConnection({}, 'id', load, async (value) => value);
  expect(load).toHaveBeenCalledTimes(2);
});
it('retries a cached conflict only once and removes a failed fresh value', async () => {
  const owner = {},
    load = vi.fn(async () => ({}));
  await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
  const receive = vi.fn(async () => {
    throw new ApiError('CONFLICT', 'changed');
  });
  await expect(withCachedWebhookConnection(owner, 'id', load, receive)).rejects.toThrow('changed');
  expect(receive).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledTimes(2);
  await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
  expect(load).toHaveBeenCalledTimes(3);
});
it('uses a configured TTL and disables storage with zero', async () => {
  for (const ttl of ['1', '0']) {
    vi.stubEnv('OCMGR_WEBHOOK_CONNECTION_CACHE_MS', ttl);
    const owner = {},
      load = vi.fn(async () => ({}));
    await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
    expect(load).toHaveBeenCalledTimes(2);
  }
});

it('treats an empty environment value as the default, as doctor does', async () => {
  vi.stubEnv('OCMGR_WEBHOOK_CONNECTION_CACHE_MS', '');
  const owner = {},
    load = vi.fn(async () => ({}));
  await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
  await withCachedWebhookConnection(owner, 'id', load, async (value) => value);
  expect(load).toHaveBeenCalledOnce();
});
