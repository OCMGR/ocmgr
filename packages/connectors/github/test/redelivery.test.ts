import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { redeliverGitHubFailures } from '../src/redelivery.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const now = Date.parse('2026-12-06T12:00:00Z');
const row = (id: number, extra = {}) => ({
  id,
  guid: `guid-${id}`,
  installation_id: 10,
  delivered_at: new Date(now - 60_000).toISOString(),
  status_code: 503,
  ...extra,
});
const base = {
  appId: '1',
  pem,
  installationId: 10,
  since: new Date(now - 3600_000).toISOString(),
  limit: 25,
  dryRun: false,
  now: () => now,
};

describe('GitHub App redelivery', () => {
  it('only claims null, 429 and 5xx; never deliberate 4xx, redirects or success', async () => {
    const statuses = [
      null,
      100,
      200,
      202,
      301,
      399,
      400,
      401,
      403,
      404,
      410,
      413,
      422,
      429,
      499,
      500,
      503,
      599,
      600,
    ];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : Response.json(statuses.map((status_code, i) => row(i + 1, { status_code }))),
      );
    const claim = vi.fn(async (_delivery: { status_code: number | null }) => true);
    expect(await redeliverGitHubFailures({ ...base, fetch: fetcher, claim })).toMatchObject({
      requested: 5,
    });
    expect(claim.mock.calls.map(([d]) => d.status_code)).toEqual([null, 429, 500, 503, 599]);
  });
  it('filters installation, time and success; uses a JWT and accepts an empty 202', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json([
          row(1),
          row(2, { status_code: 200 }),
          row(3, { installation_id: 99 }),
          row(4, { delivered_at: new Date(now - 7200_000).toISOString() }),
          row(5, { status_code: null }),
        ]),
      )
      .mockResolvedValue(new Response(null, { status: 202 }));
    const claim = vi.fn(async () => true);
    expect(await redeliverGitHubFailures({ ...base, fetch: fetcher, claim })).toMatchObject({
      requested: 2,
      pages: 1,
    });
    expect(claim).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({
      authorization: expect.stringMatching(/^Bearer [^.]+\.[^.]+\.[^.]+$/),
    });
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      'https://api.github.com/app/hook/deliveries/1/attempts',
    );
  });
  it('asks for the exact delivery when its id is past what a number can hold', async () => {
    const id = '3853120732796035072';
    const page = JSON.stringify([row(1)]).replace('"id":1,', `"id":${id},`);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(page))
      .mockResolvedValue(new Response(null, { status: 202 }));
    const claim = vi.fn(async (_delivery: { id: string }) => true);
    expect(await redeliverGitHubFailures({ ...base, fetch: fetcher, claim })).toMatchObject({
      scanned: 1,
      requested: 1,
    });
    expect(claim.mock.calls[0]?.[0].id).toBe(id);
    expect(fetcher.mock.calls[1]?.[0]).toBe(
      `https://api.github.com/app/hook/deliveries/${id}/attempts`,
    );
  });
  it('refuses a list that is not JSON without repeating it', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('<html>'));
    await expect(
      redeliverGitHubFailures({ ...base, fetch: fetcher, claim: async () => true }),
    ).rejects.toThrow('unreadable hook deliveries');
  });
  it('follows cursor links but stops after five pages even if GitHub never ends', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json([row(1, { status_code: 200 })], {
        headers: { link: '<https://api.github.com/app/hook/deliveries?cursor=next>; rel="next"' },
      }),
    );
    expect(
      await redeliverGitHubFailures({ ...base, fetch: fetcher, claim: async () => true }),
    ).toMatchObject({ pages: 5, truncated: true, requested: 0 });
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(fetcher.mock.calls[1]?.[0]).toContain('cursor=next');
  });
  it('bounds requests and deduplicates GUIDs both across pages and reruns', async () => {
    const claimed = new Set(['guid-1']);
    const claim = async (d: { guid: string }, dryRun: boolean) => {
      if (claimed.has(d.guid)) return false;
      if (!dryRun) claimed.add(d.guid);
      return true;
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : Response.json([row(1), row(2), row(2), row(3)]),
      );
    expect(
      await redeliverGitHubFailures({ ...base, fetch: fetcher, claim, limit: 1 }),
    ).toMatchObject({ requested: 1, skipped: 1, truncated: true });
    expect(await redeliverGitHubFailures({ ...base, fetch: fetcher, claim })).toMatchObject({
      requested: 1,
      skipped: 2,
    });
    expect(await redeliverGitHubFailures({ ...base, fetch: fetcher, claim })).toMatchObject({
      requested: 0,
      skipped: 3,
    });
  });
  it('dry-run performs reads, leaves claims alone and never POSTs', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json([row(1)]));
    const claim = vi.fn(async () => true);
    expect(
      await redeliverGitHubFailures({ ...base, fetch: fetcher, claim, dryRun: true }),
    ).toMatchObject({ eligible: 1, requested: 0, dryRun: true });
    expect(claim).toHaveBeenCalledWith(
      expect.objectContaining({ guid: 'guid-1' }),
      true,
      expect.any(Function),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('never forwards its JWT to a pagination URL supplied by another host', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json([], {
        headers: { link: '<https://evil.test/app/hook/deliveries?cursor=next>; rel="next"' },
      }),
    );
    await expect(
      redeliverGitHubFailures({ ...base, fetch: fetcher, claim: async () => true }),
    ).rejects.toThrow('pagination');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('refuses an unbounded lookback before network work', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(
      redeliverGitHubFailures({
        ...base,
        since: new Date(now - 86400_001).toISOString(),
        fetch: fetcher,
        claim: async () => true,
      }),
    ).rejects.toThrow('24 hours');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('counts an accepted redelivery even if releasing the response fails', async () => {
  const cancel = vi.fn(async () => {
    throw new Error('stream closed');
  });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([row(1)]))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 202 }));
  expect(
    await redeliverGitHubFailures({ ...base, fetch: fetcher, claim: async () => true }),
  ).toMatchObject({ requested: 1, failed: 0 });
  expect(cancel).toHaveBeenCalledOnce();
});
