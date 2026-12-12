import { afterEach, expect, it, vi } from 'vitest';
import { createCircleConnector } from '../src/index.js';
import { resolveCircleSetup } from '../src/setup.js';

const config = { monthlyRequestBudget: 1000 };
const token = 'test-private-token';
afterEach(() => vi.useRealTimers());

it('finds only the community ID with one bounded server-side request', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      Response.json({ id: 123, name: 'Private community', reply_to_email: 'private@example.test' }),
    );
  const connector = createCircleConnector({ fetch });
  expect(await connector.resolveSetup?.(config, { token })).toEqual({
    ...config,
    communityId: '123',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith('https://app.circle.so/api/admin/v2/community', {
    headers: { Authorization: `Token ${token}`, Accept: 'application/json' },
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
});

it('preserves an explicit community boundary and requires valid budget/token before lookup', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  expect(await resolveCircleSetup({ ...config, communityId: '999' }, {}, fetch)).toEqual({
    ...config,
    communityId: '999',
  });
  await expect(resolveCircleSetup({}, { token }, fetch)).rejects.toThrow();
  await expect(resolveCircleSetup(config, {}, fetch)).rejects.toThrow('Admin API v2 token');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  () => new Response(token, { status: 401 }),
  () => new Response(token, { status: 403 }),
  () => new Response(token, { status: 429 }),
  () => new Response(token, { status: 500 }),
  () => Response.json({ id: -1 }),
  () => Response.json({ id: Number.MAX_SAFE_INTEGER + 1 }),
  () => Response.json({ id: '123' }),
  () => new Response('x'.repeat(256 * 1024 + 1)),
  () => new Response('not JSON'),
])('refuses failed or malformed lookups without disclosing provider details', async (response) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response());
  const error = await resolveCircleSetup(config, { token }, fetch).catch((e: Error) => e);
  expect(String(error)).toContain('Could not find your Circle community');
  expect(String(error)).not.toContain(token);
});

it('bounds connection time and does not reflect transport errors', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error(token));
  await expect(resolveCircleSetup(config, { token }, fetch)).rejects.toThrow('Could not find');
  expect(timeout).toHaveBeenCalledWith(15000);
  timeout.mockRestore();
});
