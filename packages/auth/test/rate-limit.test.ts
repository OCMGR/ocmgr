/**
 * The one endpoint here that spends somebody else's resource.
 *
 * Every request to `/auth/sign-in/magic-link` puts a message in an inbox, at an
 * address the sender does not have to own and cannot be asked to prove. So it
 * is the endpoint an unauthenticated stranger can use to mail a *third party*,
 * repeatedly, and the budget on it is not a performance measure — it is the
 * difference between a sign-in form and a mail cannon pointed at whoever the
 * attacker dislikes.
 *
 * Its own file, and this is not tidiness. Better Auth keeps memory buckets in a
 * single process-wide map, keyed on the path and on a client address that is
 * not resolvable behind a reverse proxy, so a suite with the limiter on shares
 * a bucket with every other harness in the same worker. One file, one worker,
 * one budget.
 */
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_IP_HEADER,
  CLIENT_REGISTRATIONS_PER_MINUTE,
  MAGIC_LINKS_PER_MINUTE,
} from '../src/config.js';
import { type AuthHarness, authHarness, databaseUrl, PUBLIC_URL } from './harness.js';

describe.skipIf(databaseUrl() === null)('the sign-in budget', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('stops sending sign-in mail long before an inbox is full', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < MAGIC_LINKS_PER_MINUTE + 5; i += 1) {
      const asked = await h.call('/auth/sign-in/magic-link', {
        // The same address every time: this is what bombing somebody looks
        // like, and varying it would not raise the budget anyway — the bucket
        // is per path, because an address is not something a stranger owns.
        body: { email: 'victim@example.com', callbackURL: '/' },
      });
      statuses.push(asked.status);
    }
    const sent = statuses.filter((s) => s === 200).length;
    const refused = statuses.filter((s) => s === 429).length;
    expect(sent).toBeLessThanOrEqual(MAGIC_LINKS_PER_MINUTE);
    expect(refused).toBeGreaterThan(0);
    // The mailer saw exactly the ones that were allowed, and no more: a refused
    // request must be refused before anything is composed, not after.
    expect(h.links).toHaveLength(sent);
  });

  /**
   * It is on without anybody setting an environment variable.
   *
   * Better Auth's own default is "enabled when `NODE_ENV` is production", which
   * is the wrong default for something shipped as a self-host image: the
   * container sets the variable, and `ocmgr serve` from a checkout or a
   * systemd unit does not — so the protection would be absent exactly where
   * nobody would think to look for it.
   */
  it('is on because this configuration says so, not because of NODE_ENV', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const asked = await h.call('/auth/sign-in/magic-link', {
        body: { email: 'victim@example.com', callbackURL: '/' },
      });
      expect(asked.status).toBe(429);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });
});

describe.skipIf(databaseUrl() === null)('the budget for opening a sign-in link', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('lets a team behind one address open as many links as it can ask for', async () => {
    const open = () =>
      h.auth.handler(
        new Request(`${PUBLIC_URL}/auth/magic-link/verify?token=nope&callbackURL=%2F`, {
          headers: { [CLIENT_IP_HEADER]: '198.51.100.88' },
        }),
      );
    const statuses: number[] = [];
    for (let i = 0; i < MAGIC_LINKS_PER_MINUTE + 1; i++) statuses.push((await open()).status);
    expect(statuses.slice(0, MAGIC_LINKS_PER_MINUTE)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
  });
});

/**
 * The other unauthenticated write, and the other shared bucket.
 *
 * `/oauth2/register` is how Claude Code, Cursor and the MCP Inspector connect:
 * every one of them registers a client of its own rather than being configured
 * with one. The provider's default of five a minute reads as a per-client
 * budget and is not one — the bucket is keyed on a path and a client address
 * this deployment deliberately does not resolve — so five is what the whole
 * instance gets, and three people connecting two agents each exhausts it.
 */
describe.skipIf(databaseUrl() === null)('the client registration budget', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('leaves room for a team connecting several agents in the same minute', async () => {
    const statuses: number[] = [];
    // Six requests exceed the provider's default instance-wide budget of five.
    for (let i = 0; i < 6; i += 1) {
      const asked = await h.call('/auth/oauth2/register', {
        body: {
          client_name: `Client ${i}`,
          // Loopback redirects are what every local MCP client has, and are
          // only accepted for a client that declares itself native (SEP-837).
          application_type: 'native',
          redirect_uris: [`http://127.0.0.1:${7000 + i}/callback`],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      });
      statuses.push(asked.status);
    }
    expect(statuses.filter((s) => s === 429)).toEqual([]);
  });

  it('still has a ceiling, because nobody has to authenticate to reach it', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < CLIENT_REGISTRATIONS_PER_MINUTE + 5; i += 1) {
      const asked = await h.call('/auth/oauth2/register', {
        body: {
          client_name: `Flood ${i}`,
          application_type: 'native',
          redirect_uris: [`http://127.0.0.1:${8000 + i}/callback`],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      });
      statuses.push(asked.status);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });
});

describe.skipIf(databaseUrl() === null)('two-factor client budget', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
  });
  afterAll(async () => {
    await h?.close();
  });
  it.each(['verify-totp', 'verify-backup-code'])(
    'bounds raw %s attempts even without a valid challenge',
    async (path) => {
      const statuses: number[] = [];
      const verify = (ip: string) =>
        h.auth.handler(
          new Request(`${PUBLIC_URL}/auth/two-factor/${path}`, {
            method: 'POST',
            headers: {
              origin: PUBLIC_URL,
              'content-type': 'application/json',
              [CLIENT_IP_HEADER]: ip,
            },
            body: JSON.stringify({ code: 'invalid' }),
          }),
        );
      for (let i = 0; i < 7; i++) statuses.push((await verify('198.51.100.42')).status);
      expect(statuses.slice(0, 5)).not.toContain(429);
      expect(statuses.slice(5)).toEqual([429, 429]);
      expect((await verify('198.51.100.43')).status).toBe(401);
    },
  );
});

describe.skipIf(databaseUrl() === null)('required SSO mail budget', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
    const workspaceId = await h.workspace('SSO mail budget');
    await h.auth.db.insert(schema.authUser).values({
      id: 'budget-owner',
      email: 'owner@required.test',
      name: 'Owner',
      emailVerified: true,
    });
    await h.auth.db.insert(schema.authMember).values({
      id: 'budget-member',
      userId: 'budget-owner',
      organizationId: workspaceId,
      role: 'owner',
    });
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: 'budget-domain',
      domain: 'required.test',
      organizationId: workspaceId,
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: 'budget-provider',
      providerId: 'budget-provider',
      issuer: 'https://idp.example.com',
      domain: 'required.test',
      organizationId: workspaceId,
      domainVerified: true,
      enabled: true,
      requireSso: true,
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('charges owners, affected addresses and other domains to the same budget with identical success responses', async () => {
    const ssoMail = vi.spyOn(h.auth.mailer, 'sendSsoLink');
    const magicMail = vi.spyOn(h.auth.mailer, 'sendMagicLink');
    const addresses = ['owner@required.test', 'unknown@required.test', 'outside@example.com'];
    for (let i = 0; i < MAGIC_LINKS_PER_MINUTE + 2; i++) {
      const response = await h.auth.handler(
        new Request(`${PUBLIC_URL}/auth/sign-in/magic-link`, {
          method: 'POST',
          headers: {
            origin: PUBLIC_URL,
            'content-type': 'application/json',
            [CLIENT_IP_HEADER]: '198.51.100.71',
          },
          body: JSON.stringify({ email: addresses[i % addresses.length], callbackURL: '/' }),
        }),
      );
      expect(response.status).toBe(i < MAGIC_LINKS_PER_MINUTE ? 200 : 429);
      if (response.ok) expect(await response.json()).toEqual({ status: true });
    }
    expect(ssoMail.mock.calls.length + magicMail.mock.calls.length).toBe(MAGIC_LINKS_PER_MINUTE);
    expect(ssoMail).toHaveBeenCalled();
    expect(magicMail).toHaveBeenCalled();
  });
});

describe.skipIf(databaseUrl() === null)('passkey client budgets', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ rateLimit: true });
  });
  afterAll(async () => {
    await h?.close();
  });
  it.each([
    ['/passkey/generate-authenticate-options', 'GET'],
    ['/passkey/verify-authentication', 'POST'],
    ['/two-factor/passkey/options', 'POST'],
    ['/two-factor/passkey/verify', 'POST'],
  ])('limits %s independently to five per minute per client', async (path, method) => {
    const call = (ip: string) =>
      h.auth.handler(
        new Request(`${PUBLIC_URL}/auth${path}`, {
          method,
          headers: {
            origin: PUBLIC_URL,
            [CLIENT_IP_HEADER]: ip,
            ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
          },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
      );
    for (let i = 0; i < 5; i++) expect((await call('198.51.100.190')).status).not.toBe(429);
    expect((await call('198.51.100.190')).status).toBe(429);
    expect((await call('198.51.100.191')).status).not.toBe(429);
  });
});
