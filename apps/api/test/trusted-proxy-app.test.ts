/**
 * The trusted-proxy rule as the app actually applies it (ADR 0024).
 *
 * `trusted-proxy.test.ts` covers the resolver; this covers what the resolver is
 * *for*. Two facts, and they are the whole reason the rule exists:
 *
 * 1. Behind a trusted proxy, one client exhausting the unauthenticated budget
 *    leaves every other client's budget alone; a shared bucket would let one
 *    caller exhaust the whole instance's allowance.
 * 2. With nothing trusted, a caller cannot buy itself a fresh budget by sending
 *    a header. It stays in the one shared bucket however many addresses it
 *    invents.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const hasDb = databaseUrl() !== null;

/**
 * A budget small enough to exhaust in a few requests. `limit` is per bucket,
 * so with a trusted proxy each address gets three and without one they share
 * three.
 */
const TIGHT = { limit: 3, intervalSeconds: 60 };

/** A request that presents a bad key, from `ip`, through one proxy. */
function badKey(h: ApiHarness, ip: string): Promise<Response> {
  return h.request('/v1/members', {
    token: 'ocmgr_live_00000000-0000-0000-0000-000000000000_nope',
    headers: { 'x-forwarded-for': ip },
  });
}

/** Spend a bucket dry and report the status of the request after it. */
async function exhaust(h: ApiHarness, ip: string): Promise<number> {
  for (let i = 0; i < TIGHT.limit; i += 1) await badKey(h, ip);
  return (await badKey(h, ip)).status;
}

describe.skipIf(!hasDb)('behind a trusted proxy', () => {
  let h: ApiHarness;
  afterAll(async () => {
    await h?.close();
  });

  it('gives each client its own unauthenticated budget', async () => {
    h = await apiHarness({ rateLimit: TIGHT, trustProxy: parseTrustProxy('1') });

    expect(await exhaust(h, '203.0.113.9')).toBe(429);
    // Everybody else is untouched, which is the whole point.
    expect((await badKey(h, '198.51.100.4')).status).toBe(401);
  });
});

describe.skipIf(!hasDb)('with nothing trusted', () => {
  let h: ApiHarness;
  afterAll(async () => {
    await h?.close();
  });

  /**
   * The spoofing case. With no proxy declared, `X-Forwarded-For` is a string a
   * stranger wrote, and believing it would let one caller mint a new budget per
   * request for ever.
   */
  it('does not let a caller buy a new budget with a header', async () => {
    h = await apiHarness({ rateLimit: TIGHT });

    for (let i = 0; i < TIGHT.limit; i += 1) await badKey(h, `203.0.113.${i}`);
    const next = await badKey(h, '203.0.113.200');
    expect(next.status).toBe(429);
  });
});

describe.skipIf(!hasDb)('GET /healthz?whoami=1', () => {
  let h: ApiHarness;
  afterAll(async () => {
    await h?.close();
  });

  interface WhoAmI {
    status: string;
    client: {
      ip: string | null;
      proto: string | null;
      forwardedHops: number;
      trustProxy: string;
    };
  }

  /**
   * `doctor`'s `trusted_proxy` check is the caller of this, from outside, over
   * the public URL — the only way to find out what the proxy in front actually
   * appends, which no amount of reading configuration reveals.
   */
  it('reports what the process made of the request', async () => {
    h = await apiHarness({ trustProxy: parseTrustProxy('1') });
    const body = await h.json<WhoAmI>('/healthz?whoami=1', {
      token: null,
      headers: { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' },
    });
    expect(body.status).toBe('ok');
    expect(body.client).toEqual({
      ip: '203.0.113.9',
      proto: 'https',
      forwardedHops: 1,
      trustProxy: 'hops',
    });
  });

  it('says so when nothing is trusted, which is the misconfiguration', async () => {
    await h.close();
    h = await apiHarness();
    const body = await h.json<WhoAmI>('/healthz?whoami=1', {
      token: null,
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    expect(body.client.ip).toBeNull();
    expect(body.client.forwardedHops).toBe(1);
    expect(body.client.trustProxy).toBe('none');
  });

  /**
   * The topology stays in. Which ranges this instance trusts is a fact about
   * the deployment rather than about the caller, and this endpoint has no
   * credential.
   */
  it('never names the addresses it trusts', async () => {
    await h.close();
    h = await apiHarness({ trustProxy: parseTrustProxy('10.0.0.0/8') });
    const text = await (await h.request('/healthz?whoami=1', { token: null })).text();
    expect(text).not.toContain('10.0.0.0');
    expect(text).toContain('"trustProxy":"peers"');
  });

  it('is not on the plain health check, which is a container probe', async () => {
    const body = await h.json<Record<string, unknown>>('/healthz', { token: null });
    expect(body.client).toBeUndefined();
    expect(body.status).toBe('ok');
  });
});
