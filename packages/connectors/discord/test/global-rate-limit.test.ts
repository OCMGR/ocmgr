import { afterEach, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/client.js';

afterEach(() => vi.restoreAllMocks());
it.each(['body', 'header'])(
  'honours a global 429 from the %s across connections using the shared bot',
  async (source) => {
    let now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const sleep = vi.fn(async (ms: number) => {
      now += ms;
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { retry_after: 0.25, ...(source === 'body' ? { global: true } : {}) },
          { status: 429, headers: source === 'header' ? { 'X-RateLimit-Global': 'true' } : {} },
        ),
      )
      .mockResolvedValue(Response.json({}));
    const headers = { Authorization: `Bot fixture-${source}` };
    const first = new ApiClient(
      'https://discord.com/api/v10',
      headers,
      { fetch: fetcher, sleep, deferRateLimits: true },
      0,
      true,
    );
    await expect(first.request('/guilds/1')).rejects.toMatchObject({ retryAfterSeconds: 0.25 });
    const second = new ApiClient(
      'https://discord.com/api/v10',
      headers,
      { fetch: fetcher, sleep },
      0,
      true,
    );
    await second.request('/guilds/2');
    expect(sleep).toHaveBeenCalledWith(250, expect.anything());
    expect(now).toBe(100_250);
  },
);
it('retries a global 429 after retry_after', async () => {
  const sleep = vi.fn(async () => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ global: true, retry_after: 0.5 }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({}));
  await new ApiClient('https://discord.com/api/v10', {}, { sleep, fetch: fetcher }).request(
    '/guilds/1',
  );
  expect(sleep).toHaveBeenCalledWith(500, undefined);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('paces concurrent connections after a global pause instead of releasing a burst', async () => {
  let now = 200_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const dispatched: number[] = [];
  const options = {
    sleep: async (ms: number) => {
      now += ms;
    },
    fetch: vi.fn<typeof fetch>(async () => {
      dispatched.push(now);
      return dispatched.length === 1
        ? Response.json({ global: true, retry_after: 1 }, { status: 429 })
        : Response.json({});
    }),
  };
  const headers = { Authorization: 'Bot fixture-concurrent' };
  const client = (deferRateLimits = false) =>
    new ApiClient('https://discord.com/api/v10', headers, { ...options, deferRateLimits }, 0, true);
  await expect(client(true).request('/guilds/1')).rejects.toMatchObject({ retryAfterSeconds: 1 });
  await Promise.all([
    client().request('/guilds/2'),
    client().request('/guilds/3'),
    client().request('/guilds/4'),
  ]);
  expect(dispatched).toEqual([200_000, 201_000, 201_020, 201_040]);
});
