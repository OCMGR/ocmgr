import { createHmac } from 'node:crypto';
import { CLIENT_IP_HEADER, type OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createScimRuntime,
  type ScimDb,
  scimCredentialSecret,
} from '../../../packages/auth/src/scim.js';
import { mountAuth } from '../src/auth-mount.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';
import { parseTrustProxy, trustedProxy } from '../src/trusted-proxy.js';

const TOKEN = 'ba_scim_credential_test.valid-secret';
const BAD_TOKEN = 'ba_scim_credential_test.wrong-secret';
const IP = '203.0.113.7';
let now = 1_000_000;

function fixture(proxy = '1') {
  const credential = {
    id: 'credential-record',
    credentialId: 'ba_scim_credential_test',
    hashVersion: 'v1',
    tokenDigest: createHmac('sha256', scimCredentialSecret('test-secret'))
      .update(TOKEN)
      .digest('base64url'),
    status: 'active',
    expiresAt: new Date(now + 86_400_000),
  };
  const lookup = vi.fn(async () => [
    {
      credential,
      connection: { status: 'active', connectionId: 'scim-test', provisioningDomainId: 'test' },
    },
  ]);
  const db = {
    transaction: vi.fn(),
    select: vi.fn(() => ({
      from: () => ({ innerJoin: () => ({ where: () => ({ limit: lookup }) }) }),
    })),
    update: vi.fn(() => ({ set: () => ({ where: async () => [] }) })),
  };
  const scim = createScimRuntime(
    db as unknown as ScimDb,
    { secret: 'test-secret', publicUrl: 'https://ocmgr.test' },
    String,
  );
  const protocol = vi.fn(async () => Response.json({ Resources: [] }));
  const handler = vi.fn((request: Request) => scim.handle(request, protocol));
  const app = new Hono<ApiEnv>();
  app.onError(() => new Response(null, { status: 500 }));
  app.use('*', trustedProxy(parseTrustProxy(proxy)));
  mountAuth(app, {
    auth: { scim, handler } as unknown as OcmgrAuth,
    db: {} as TenantDb,
    limiter: new RateLimiter(),
    publicUrl: 'https://ocmgr.test',
  });
  const request = (ip = IP, token: string | null = BAD_TOKEN, path = '/auth/scim/v2/Users') =>
    app.request(path, {
      headers: {
        'x-forwarded-for': ip,
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
    });
  return { request, lookup, handler, credential };
}

describe('SCIM anonymous throttling at the API mount', () => {
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([BAD_TOKEN, null])(
    'throttles failed token %s before lookup, independently per client',
    async (token) => {
      const f = fixture();
      for (let i = 0; i < 60; i++) expect((await f.request(IP, token)).status).toBe(401);
      const before = f.lookup.mock.calls.length;
      const limited = await f.request(IP, token);
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('1');
      expect(limited.headers.get('content-type')).toBe('application/scim+json');
      expect(await limited.json()).toEqual({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
        status: '429',
        detail: 'Too many failed authentication attempts. Retry later.',
      });
      expect(f.lookup).toHaveBeenCalledTimes(before);
      expect(f.handler).toHaveBeenCalledTimes(60);
      expect((await f.request('203.0.113.8', token)).status).toBe(401);
      now += 1000;
      expect((await f.request(IP, token)).status).toBe(401);
    },
  );

  it('does not charge successful authentication and admits a known valid token past the budget', async () => {
    const f = fixture();
    for (let i = 0; i < 100; i++) expect((await f.request(IP, TOKEN)).status).toBe(200);
    for (let i = 0; i < 60; i++) expect((await f.request()).status).toBe(401);
    expect((await f.request()).status).toBe(429);
    const before = f.lookup.mock.calls.length;
    expect((await f.request(IP, TOKEN)).status).toBe(200);
    expect(f.lookup).toHaveBeenCalledTimes(before + 1);
    expect(f.handler.mock.calls.at(-1)?.[0].headers.get(CLIENT_IP_HEADER)).toBeNull();
    expect((await f.request()).status).toBe(429);
  });

  it('does not cache or charge a credential lookup error', async () => {
    const f = fixture();
    f.lookup.mockRejectedValueOnce(new Error('Database unavailable'));
    expect((await f.request(IP, TOKEN)).status).toBe(500);
    for (let i = 0; i < 60; i++) expect((await f.request()).status).toBe(401);
    expect((await f.request(IP, TOKEN)).status).toBe(429);
    expect(f.lookup).toHaveBeenCalledTimes(61);
  });

  it('keeps the authenticated 600/minute connection budget', async () => {
    const f = fixture();
    for (let i = 0; i < 600; i++) expect((await f.request(IP, TOKEN)).status).toBe(200);
    const limited = await f.request(IP, TOKEN);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.headers.get('content-type')).toBe('application/scim+json');
    for (let i = 0; i < 60; i++) expect((await f.request()).status).toBe(401);
  });

  it('requires first-use and expired-cache tokens at an exhausted address to wait', async () => {
    const f = fixture();
    for (let i = 0; i < 60; i++) await f.request();
    expect((await f.request(IP, TOKEN)).status).toBe(429);
    now += 1000;
    expect((await f.request(IP, TOKEN)).status).toBe(200);
    now += 5 * 60_000;
    for (let i = 0; i < 60; i++) await f.request();
    expect((await f.request(IP, TOKEN)).status).toBe(429);
  });

  it.each(['revoked', 'expired'])(
    'rechecks a known token that becomes %s and removes its bypass',
    async (state) => {
      const f = fixture();
      expect((await f.request(IP, TOKEN)).status).toBe(200);
      for (let i = 0; i < 60; i++) await f.request();
      if (state === 'revoked') f.credential.status = 'revoked';
      else f.credential.expiresAt = new Date(now);
      expect((await f.request(IP, TOKEN)).status).toBe(401);
      const before = f.lookup.mock.calls.length;
      expect((await f.request(IP, TOKEN)).status).toBe(429);
      expect(f.lookup).toHaveBeenCalledTimes(before);
    },
  );

  it('shares the IPv6 /64 budget across addresses and endpoint paths', async () => {
    const f = fixture();
    for (let i = 0; i < 60; i++)
      expect((await f.request(`2001:db8:1234:5678::${i + 1}`)).status).toBe(401);
    expect(
      (await f.request('2001:db8:1234:5678:abcd::1', BAD_TOKEN, '/auth/scim/v2/Groups')).status,
    ).toBe(429);
    expect((await f.request('2001:db8:1234:5679::1')).status).toBe(401);
    expect(f.lookup).toHaveBeenCalledTimes(61);
  });

  it('does not trust spoofed forwarding addresses when proxy trust is off', async () => {
    const f = fixture('off');
    for (let i = 0; i < 60; i++) await f.request();
    expect((await f.request('203.0.113.8')).status).toBe(429);
    expect(f.lookup).toHaveBeenCalledTimes(60);
  });

  it('bounds concurrent failed lookups with reservations', async () => {
    const f = fixture();
    const responses = await Promise.all(Array.from({ length: 70 }, () => f.request()));
    expect(responses.filter((r) => r.status === 401)).toHaveLength(60);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(10);
    expect(f.lookup).toHaveBeenCalledTimes(60);
  });
});
