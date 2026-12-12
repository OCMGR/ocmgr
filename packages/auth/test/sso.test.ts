import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acceptsSamlIdentity } from '../src/saml.js';
import { scimAddress } from '../src/scim.js';
import { memberRole, resolveSession } from '../src/session.js';
import {
  acceptsOidcIdentity,
  hasSamlProvider,
  lookupSso,
  oidcEndpointAllowed,
  oidcTransport,
  ssoAccess,
  ssoDomain,
  ssoPolicyEmailDomain,
} from '../src/sso.js';
import { SsoRoutingDomain } from '../src/sso-routing.js';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';
import { mockOidcIssuer } from './sso-issuer.js';
import { emailSignIn, enroll, totp } from './two-factor-helpers.js';

it('refuses freemail and non-domain inputs', () => {
  for (const value of [
    'gmail.com',
    'outlook.com',
    'https://acme.test',
    'person@acme.test',
    '*.acme.test',
    'acme.test/path',
    'acme.test?query',
  ])
    expect(() => ssoDomain(value)).toThrow();
  expect(ssoDomain('ACME.test')).toBe('acme.test');
});

it('uses ASCII DNS names for policy while keeping asserted mailboxes exact', () => {
  const domain = ssoDomain('BÜCHER.test');
  const mailbox = 'person@xn--bcher-kva.test';
  expect(domain).toBe('xn--bcher-kva.test');
  expect(SsoRoutingDomain.shape.domain.parse(domain)).toBe(domain);
  for (const email of [
    mailbox,
    'person@bücher.test',
    'person@bu\u0308cher.test',
    'person@bücher。test.',
  ])
    expect(ssoPolicyEmailDomain(email)).toBe(domain);
  expect(ssoPolicyEmailDomain('person@sub.bücher.test')).not.toBe(domain);
  expect(ssoPolicyEmailDomain('person@bücher.test/path')).toBe('');
  for (const email of [mailbox, 'person@bücher.test']) {
    const expected = email === mailbox ? null : 'SSO_DOMAIN_MISMATCH';
    expect(
      acceptsOidcIdentity(domain, {
        providerUser: { email },
        providerClaims: {},
        verifiedIdTokenClaims: {},
      }),
    ).toBe(expected);
    expect(acceptsSamlIdentity(domain, email)).toBe(expected);
    if (email === mailbox) expect(scimAddress(email, domain)).toBe(mailbox);
    else expect(() => scimAddress(email, domain)).toThrow();
  }
  for (const name of ['example.рф', 'example.xn--p1ai']) {
    expect(() => ssoDomain(name)).toThrow();
    expect(SsoRoutingDomain.shape.domain.safeParse(name).success).toBe(false);
  }
});

it('checks the asserted mailbox and the signed Google Workspace domain', () => {
  const accepts = (
    email: string,
    hd?: string,
    verified: unknown = true,
    signedVerified?: boolean,
  ) =>
    acceptsOidcIdentity('acme.test', {
      providerUser: { email },
      providerClaims: { email_verified: verified, hd: 'acme.test' },
      verifiedIdTokenClaims: {
        iss: 'https://accounts.google.com',
        hd,
        email_verified: signedVerified,
      },
    });
  expect(accepts('person@ACME.TEST', 'acme.test')).toBeNull();
  expect(accepts('person@acme.test')).toBe('SSO_DOMAIN_MISMATCH');
  expect(accepts('person@acme.test', 'other.test')).toBe('SSO_DOMAIN_MISMATCH');
  expect(accepts('person@acme.test', 'acme.test', false)).toBe('UNVERIFIED_SSO_EMAIL');
  expect(accepts('person@acme.test', 'acme.test', true, false)).toBe('UNVERIFIED_SSO_EMAIL');
  expect(accepts('person@acme.test@other.test', 'acme.test')).toBe('SSO_DOMAIN_MISMATCH');
});

it('requires HTTPS and a public destination for provider requests', async () => {
  expect(oidcEndpointAllowed('https://accounts.google.com')).toBe(true);
  expect(oidcEndpointAllowed('https://www.googleapis.com/oauth2/v3/certs')).toBe(true);
  const send = oidcTransport();
  await expect(send('http://example.com')).rejects.toThrow('HTTPS');
  await expect(send('https://127.0.0.1')).rejects.toThrow('public HTTPS');
});

describe.skipIf(databaseUrl() === null)('enterprise OIDC', () => {
  let h: AuthHarness;
  let idp: Awaited<ReturnType<typeof mockOidcIssuer>>;
  let workspaceId: string;
  let service: ReturnType<typeof ssoAccess>;
  let txt: string;
  beforeAll(async () => {
    idp = await mockOidcIssuer();
    h = await authHarness({ github: true, ssoTestTrustedOrigin: idp.issuer });
    workspaceId = await h.workspace('SSO');
    service = ssoAccess(h.auth, { workspaceId, operator: true, resolveTxt: async () => [[txt]] });
  });
  afterAll(async () => {
    await h?.close();
    await idp?.close();
  });

  it('requires a verified domain and protects it from conflicting claims and removal', async () => {
    const discovery = vi.spyOn(h.auth, 'fetchOidc');
    const added = await service.addDomain('acme.test');
    txt = added.domains[0]?.txt.value ?? '';
    expect(added.domains[0]?.status).toBe('pending');
    expect(added.domains[0]?.txt.name).toBe('_datum-verify.acme.test');
    expect(txt).toMatch(/^datum-verify=[a-f0-9]{32}$/);
    await expect(
      service.setProvider({
        issuer: idp.issuer,
        clientId: 'test-client',
        clientSecret: 'test-secret',
      }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    const expectedTxt = txt;
    txt = expectedTxt.slice('datum-verify='.length);
    await expect(service.verifyDomain('acme.test')).rejects.toMatchObject({ code: 'CONFIG' });
    txt = expectedTxt;
    await service.verifyDomain('acme.test');
    await expect(
      service.setProvider({ issuer: idp.issuer, clientId: 'test-client' }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(discovery).not.toHaveBeenCalled();
    discovery.mockRestore();
    const other = ssoAccess(h.auth, { workspaceId: await h.workspace('Other'), operator: true });
    await expect(other.addDomain('acme.test')).rejects.toMatchObject({ code: 'CONFLICT' });
    let transactionOpen = false;
    const transaction = h.auth.db.transaction.bind(h.auth.db);
    const transactionSpy = vi
      .spyOn(h.auth.db, 'transaction')
      .mockImplementation(async (fn, options) => {
        transactionOpen = true;
        try {
          return await transaction(fn, options);
        } finally {
          transactionOpen = false;
        }
      });
    const fetcher = h.auth.fetchOidc.bind(h.auth);
    const fetchSpy = vi.spyOn(h.auth, 'fetchOidc').mockImplementation(async (...args) => {
      expect(transactionOpen).toBe(false);
      return fetcher(...args);
    });
    const saved = await service.setProvider({
      issuer: idp.issuer,
      clientId: 'test-client',
      clientSecret: 'test-secret',
      domain: 'acme.test',
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    fetchSpy.mockRestore();
    transactionSpy.mockRestore();
    expect(saved.provider?.clientSecretSet).toBe(true);
    expect(JSON.stringify(saved)).not.toContain('test-secret');
    const [raw] = await h.auth.db
      .select()
      .from(schema.authSsoProvider)
      .where(eq(schema.authSsoProvider.organizationId, workspaceId));
    expect(raw?.oidcConfig).toContain('ocmgr-sso-v1:');
    expect(raw?.oidcConfig).not.toContain('test-secret');
    expect(saved.provider?.enabled).toBe(false);
    expect(await hasSamlProvider(h.auth, saved.provider?.providerId ?? '')).toBe(false);
    expect(await lookupSso(h.auth, 'unknown@acme.test')).toEqual({ sso: false });
    await expect(
      service.setProvider({ issuer: idp.issuer, clientId: 'test-client' }),
    ).resolves.toMatchObject({ provider: { enabled: false, clientSecretSet: true } });
    const [retained] = await h.auth.db
      .select()
      .from(schema.authSsoProvider)
      .where(eq(schema.authSsoProvider.organizationId, workspaceId));
    expect(retained?.oidcConfig).toBe(raw?.oidcConfig);
  });

  async function signIn(email: string, activeWorkspace: string | null = workspaceId) {
    idp.setEmail(email);
    const provider = (await service.getProvider()).provider;
    // The tile URL every surface reports (CLI, REST, MCP, web).
    expect(provider?.startUrl).toBe(
      `${new URL('/auth/sso/start', h.auth.publicUrl).href}?providerId=${encodeURIComponent(provider?.providerId ?? '')}`,
    );
    const start = await h.call('/auth/sign-in/sso', {
      body: { providerId: provider?.providerId, callbackURL: '/' },
    });
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    const authorization = await fetch((start.body as { url: string }).url, { redirect: 'manual' });
    const callback = await h.call(authorization.headers.get('location') as string, {
      cookies: jar([], start.cookies),
    });
    expect(callback.status).toBe(302);
    expect(callback.location, JSON.stringify(callback.body)).not.toContain('error=');
    const [user] = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    expect(user).toBeDefined();
    const principal = await resolveSession(
      h.auth,
      new Headers({ cookie: jar([], callback.cookies).join('; ') }),
    );
    expect(principal?.workspaceId).toBe(activeWorkspace);
    expect(principal?.authMethod).toBe('sso');
    expect(principal?.ssoWorkspaceId).toBe(workspaceId);
    return user?.id as string;
  }
  it('keeps JIT available for a disabled provider test, then enables lookup', async () => {
    const id = await signIn('test-before-enabled@acme.test');
    expect(await memberRole(h.auth, id, workspaceId)).toBe('member');
    await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', enabled: true });
    expect(await lookupSso(h.auth, 'unknown@acme.test')).toMatchObject({ sso: true });
    await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', enabled: false });
    expect(await lookupSso(h.auth, 'unknown@acme.test')).toEqual({ sso: false });
    await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', enabled: true });
  });
  it('SSO skips Datum factors for an enrolled person', async () => {
    const email = 'sso-factor@acme.test';
    await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', requireSso: true });
    try {
      await signIn(email);
    } finally {
      await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', requireSso: false });
    }
  });
  it.each([false, true])(
    'keeps social JIT off and challenges enrolled users: %s',
    async (enabled) => {
      const email = enabled ? 'social-factor@acme.test' : 'social-only@acme.test';
      const factor = enabled
        ? await enroll(h, jar([], (await emailSignIn(h, email)).cookies))
        : null;
      const start = await h.call('/auth/sign-in/social', {
        body: { provider: 'github', callbackURL: '/' },
      });
      expect(start.status).toBe(200);
      const state = new URL((start.body as { url: string }).url).searchParams.get('state');
      expect(state).toBeTruthy();
      const github = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://github.com/login/oauth/access_token')
          return Response.json({ access_token: 'fixture-token', token_type: 'bearer' });
        if (url === 'https://api.github.com/user')
          return Response.json({
            id: enabled ? 12346 : 12345,
            name: 'Test person',
            login: 'social-only',
            email,
          });
        if (url === 'https://api.github.com/user/emails')
          return Response.json([{ email, verified: true, primary: true }]);
        throw new Error('Unexpected social provider request');
      });
      try {
        const callback = await h.call(
          '/auth/callback/github?' +
            new URLSearchParams({ code: 'fixture-code', state: state as string }),
          {
            cookies: jar([], start.cookies),
          },
        );
        let cookies = jar([], callback.cookies);
        if (factor) {
          expect(callback.location).toContain('/two-factor');
          expect(
            await resolveSession(h.auth, new Headers({ cookie: cookies.join('; ') })),
          ).toBeNull();
          const verified = await h.call('/auth/two-factor/verify-totp', {
            cookies,
            body: { code: totp(factor.totpURI) },
          });
          expect(verified.status).toBe(200);
          cookies = jar(cookies, verified.cookies);
        }
        const principal = await resolveSession(h.auth, new Headers({ cookie: cookies.join('; ') }));
        expect.assert(principal);
        expect(principal.email).toBe(email);
        expect(principal.authMethod).toBe('social');
        expect(await memberRole(h.auth, principal.userId, workspaceId)).toBeNull();
      } finally {
        github.mockRestore();
      }
    },
  );
  it('uses the configured sign-in scopes on every public entry point', async () => {
    const providerId = (await service.getProvider()).provider?.providerId;
    const start = await h.call('/auth/sign-in/sso', {
      body: { providerId, callbackURL: '/', scopes: ['offline_access'] },
    });
    expect(start.status).toBe(400);
  });
  it.each([
    {
      name: 'an asserted address outside the provider domain',
      email: 'alice@elsewhere.test',
      tokenVerified: true,
      userInfoVerified: true,
      domainVerified: true,
      code: 'SSO_DOMAIN_MISMATCH',
    },
    {
      name: 'an email unverified in UserInfo',
      email: 'userinfo-unverified@acme.test',
      tokenVerified: true,
      userInfoVerified: false,
      domainVerified: true,
      code: 'UNVERIFIED_SSO_EMAIL',
    },
    {
      name: 'an email unverified in the signed ID token',
      email: 'token-unverified@acme.test',
      tokenVerified: false,
      userInfoVerified: true,
      domainVerified: true,
      code: 'UNVERIFIED_SSO_EMAIL',
    },
    {
      name: 'a provider domain no longer DNS-verified',
      email: 'domain-unverified@acme.test',
      tokenVerified: true,
      userInfoVerified: true,
      domainVerified: false,
      code: 'UNVERIFIED_SSO_DOMAIN',
    },
  ])('rejects $name before creating a user or membership', async (testCase) => {
    idp.setEmail(testCase.email);
    idp.setEmailVerified(testCase.tokenVerified, testCase.userInfoVerified);
    const before = await h.auth.db.select().from(schema.authMember);
    const providerId = (await service.getProvider()).provider?.providerId as string;
    try {
      const start = await h.call('/auth/sign-in/sso', { body: { providerId, callbackURL: '/' } });
      expect(start.status).toBe(200);
      const authorization = await fetch((start.body as { url: string }).url, {
        redirect: 'manual',
      });
      // Model DNS verification being revoked while the signer is at their IdP.
      if (!testCase.domainVerified)
        await h.auth.db
          .update(schema.authSsoProvider)
          .set({ domainVerified: false })
          .where(eq(schema.authSsoProvider.providerId, providerId));
      const callback = await h.call(authorization.headers.get('location') as string, {
        cookies: jar([], start.cookies),
      });
      expect(callback.status).toBe(302);
      const location = new URL(callback.location as string, 'https://ocmgr.test');
      expect(location.pathname).toBe('/');
      expect(location.searchParams.get('error')).toBe(testCase.code);
      if (testCase.code === 'SSO_DOMAIN_MISMATCH') {
        expect(location.searchParams.get('ssoDomain')).toBe('acme.test');
        expect(location.searchParams.get('providerId')).toBe(providerId);
      }
      expect(location.href).not.toContain(testCase.email);
      expect(
        await h.auth.db
          .select()
          .from(schema.authUser)
          .where(eq(schema.authUser.email, testCase.email)),
      ).toEqual([]);
      expect(await h.auth.db.select().from(schema.authMember)).toEqual(before);
      expect(
        await resolveSession(h.auth, new Headers({ cookie: jar([], callback.cookies).join('; ') })),
      ).toBeNull();
    } finally {
      idp.setEmailVerified(true, true);
      if (!testCase.domainVerified)
        await h.auth.db
          .update(schema.authSsoProvider)
          .set({ domainVerified: true })
          .where(eq(schema.authSsoProvider.providerId, providerId));
    }
  });
  it('JIT provisions a member and reuses its linked account', async () => {
    const id = await signIn('new@acme.test');
    expect(await memberRole(h.auth, id, workspaceId)).toBe('member');
    expect(await signIn('new@acme.test')).toBe(id);
    const accounts = await h.auth.db
      .select()
      .from(schema.authAccount)
      .where(eq(schema.authAccount.userId, id));
    expect(accounts).toHaveLength(1);
  });
  it('honours viewer default and links an existing magic-link identity', async () => {
    await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ ssoDefaultRole: 'viewer' })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { ssoDefaultRole: 'viewer' },
        }),
    );
    await h.call('/auth/sign-in/magic-link', {
      body: { email: 'existing@acme.test', callbackURL: '/' },
    });
    await h.call(h.links.at(-1)?.url as string);
    const [before] = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'existing@acme.test'));
    const id = await signIn('existing@acme.test');
    expect(id).toBe(before?.id);
    expect(await memberRole(h.auth, id, workspaceId)).toBe('viewer');
  });
  it('leaves workspace selection to a user who gains a second membership at sign-in', async () => {
    const email = 'two-workspaces@acme.test';
    await h.call('/auth/sign-in/magic-link', { body: { email, callbackURL: '/' } });
    await h.call(h.links.at(-1)?.url as string);
    await h.joinWorkspace(email, await h.workspace('Existing membership'));
    const id = await signIn(email, null);
    expect(await memberRole(h.auth, id, workspaceId)).toBe('viewer');
  });
  it('refuses unverified provider sign-in and suppresses public lookup', async () => {
    const providerId = (await service.getProvider()).provider?.providerId;
    await h.auth.db
      .update(schema.authSsoProvider)
      .set({ domainVerified: false })
      .where(eq(schema.authSsoProvider.organizationId, workspaceId));
    expect(await lookupSso(h.auth, 'acme.test')).toEqual({ sso: false });
    const result = await h.call('/auth/sign-in/sso', { body: { providerId, callbackURL: '/' } });
    expect(result.status).toBe(401);
    await h.auth.db
      .update(schema.authSsoProvider)
      .set({ domainVerified: true })
      .where(eq(schema.authSsoProvider.organizationId, workspaceId));
  });
  it.each(['member', 'viewer'] as const)(
    'refuses %s through every management path',
    async (role) => {
      const email = `${role}-admin-test@acme.test`;
      await h.call('/auth/sign-in/magic-link', { body: { email, callbackURL: '/' } });
      const signed = await h.call(h.links.at(-1)?.url as string);
      const userId = await h.joinWorkspace(email, workspaceId, role);
      const denied = ssoAccess(h.auth, { workspaceId, userId });
      await expect(denied.listDomains()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(denied.addDomain('other.test')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(denied.verifyDomain('acme.test')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(denied.removeDomain('acme.test')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        denied.setProvider({
          issuer: idp.issuer,
          clientId: 'test-client',
          clientSecret: 'test-secret',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(denied.removeProvider()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const providerId = (await service.getProvider()).provider?.providerId;
      for (const path of [
        'register',
        'update-provider',
        'delete-provider',
        'request-domain-verification',
        'verify-domain',
        'providers',
        'get-provider',
      ]) {
        const result = await h.call(
          `/auth/sso/${path}${path === 'get-provider' ? `?providerId=${providerId}` : ''}`,
          {
            method: ['providers', 'get-provider'].includes(path) ? 'GET' : 'POST',
            cookies: jar([], signed.cookies),
            ...(!['providers', 'get-provider'].includes(path)
              ? {
                  body: {
                    providerId,
                    issuer: idp.issuer,
                    domain: 'acme.test',
                    organizationId: workspaceId,
                    oidcConfig: {
                      clientId: 'test-client',
                      clientSecret: 'different-secret',
                      discoveryEndpoint: `${idp.issuer}/.well-known/openid-configuration`,
                    },
                  },
                }
              : {}),
          },
        );
        expect(result.status, path).toBe(403);
      }
    },
  );
  it.each([
    { methods: ['client_secret_basic'], expected: 'basic' },
    { methods: ['client_secret_post'], expected: 'post' },
    { methods: ['client_secret_post', 'client_secret_basic'], expected: 'basic' },
    { methods: undefined, expected: 'basic' },
  ] as const)(
    'discovers token authentication: $expected ($methods)',
    async ({ methods, expected }) => {
      idp.setTokenAuthMethods(methods ? [...methods] : undefined, expected);
      try {
        const saved = await service.setProvider({
          issuer: idp.issuer,
          clientId: 'test-client',
          tokenAuth: null,
        });
        expect(saved.provider).toMatchObject({ tokenAuth: expected, tokenAuthOverride: null });
        await signIn(`method-${expected}-${methods?.length ?? 0}@acme.test`);
        expect(idp.tokenMethods.at(-1)).toBe(expected);
      } finally {
        idp.setTokenAuthMethods(['client_secret_basic']);
        await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', tokenAuth: null });
      }
    },
  );
  it('overrides discovery, retains the sealed secret during metadata edits, and clears the override', async () => {
    const read = async () =>
      (
        await h.auth.db
          .select()
          .from(schema.authSsoProvider)
          .where(eq(schema.authSsoProvider.organizationId, workspaceId))
      )[0];
    const original = await read();
    idp.setTokenAuthMethods(['client_secret_basic', 'client_secret_post'], 'post');
    try {
      await service.setProvider({
        issuer: idp.issuer,
        clientId: 'test-client',
        tokenAuth: 'post',
        displayName: 'Acme Login',
        preset: 'auth0',
      });
      const updated = await read();
      expect(JSON.parse(updated?.oidcConfig ?? '{}').clientSecret).toBe(
        JSON.parse(original?.oidcConfig ?? '{}').clientSecret,
      );
      expect((await service.getProvider()).provider).toMatchObject({
        displayName: 'Acme Login',
        tokenAuth: 'post',
        tokenAuthOverride: 'post',
        preset: 'auth0',
      });
      const lookup = await lookupSso(h.auth, 'unknown@acme.test');
      expect(lookup).toEqual({
        sso: true,
        providerId: original?.providerId,
        preset: 'auth0',
        displayName: 'Acme Login',
        required: false,
      });
      expect(await lookupSso(h.auth, 'new@acme.test')).toEqual(lookup);
      await signIn('override-post@acme.test');
      expect(idp.tokenMethods.at(-1)).toBe('post');
      await service.setProvider({ issuer: idp.issuer, clientId: 'test-client', enabled: false });
      expect((await service.getProvider()).provider).toMatchObject({
        displayName: 'Acme Login',
        tokenAuthOverride: 'post',
      });
    } finally {
      idp.setTokenAuthMethods(['client_secret_basic']);
      await service.setProvider({
        issuer: idp.issuer,
        clientId: 'test-client',
        tokenAuth: null,
        displayName: null,
        enabled: true,
      });
    }
    expect((await service.getProvider()).provider).toMatchObject({
      displayName: null,
      tokenAuth: 'basic',
      tokenAuthOverride: null,
    });
    await signIn('override-reset@acme.test');
  });
  it.each(['common', 'organizations', 'consumers'])(
    'rejects the Entra %s issuer clearly',
    async (tenant) => {
      await expect(
        service.setProvider({
          issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
          clientId: 'test-client',
        }),
      ).rejects.toThrow('tenant-specific Microsoft Entra issuer');
    },
  );
  it('refuses to attach a fetched provider to a different default domain', async () => {
    const workspaceId = await h.workspace('Domain changed during discovery');
    let proof = '';
    const setup = ssoAccess(h.auth, {
      workspaceId,
      operator: true,
      resolveTxt: async () => [[proof]],
    });
    const verify = async (domain: string) => {
      const added = await setup.addDomain(domain);
      proof = added.domains.find((row) => row.domain === domain)?.txt.value ?? '';
      await setup.verifyDomain(domain);
    };
    await verify('first.example');
    const fetcher = h.auth.fetchOidc.bind(h.auth);
    const discovery = vi.spyOn(h.auth, 'fetchOidc').mockImplementationOnce(async (...args) => {
      await setup.removeDomain('first.example');
      await verify('second.example');
      return fetcher(...args);
    });
    try {
      await expect(
        setup.setProvider({ issuer: idp.issuer, clientId: 'client', clientSecret: 'secret' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect((await setup.getProvider()).provider).toBeNull();
    } finally {
      discovery.mockRestore();
    }
  });

  it('leaves the saved provider intact when discovery fails', async () => {
    const original = await service.getProvider();
    idp.setDiscoveryFailure(true);
    try {
      await expect(
        service.setProvider({ issuer: idp.issuer, clientId: 'test-client', tokenAuth: null }),
      ).rejects.toThrow('OIDC discovery did not succeed');
      expect(await service.getProvider()).toEqual(original);
    } finally {
      idp.setDiscoveryFailure(false);
    }
  });
  it('preserves a trailing-slash issuer through discovery and sign-in', async () => {
    await service.removeProvider();
    idp.setTrailingSlash(true);
    idp.setTokenAuthMethods(['client_secret_post'], 'post');
    await expect(
      service.setProvider({
        issuer: idp.issuer.slice(0, -1),
        clientId: 'test-client',
        clientSecret: 'test-secret',
      }),
    ).rejects.toThrow('trailing slash');
    const saved = await service.setProvider({
      issuer: idp.issuer,
      clientId: 'test-client',
      clientSecret: 'test-secret',
      preset: 'auth0',
    });
    expect(saved.provider).toMatchObject({
      issuer: idp.issuer,
      tokenAuth: 'post',
      tokenAuthOverride: null,
    });
    expect((await service.testProvider()).issuerMatch).toBe(true);
    await signIn('trailing-slash@acme.test');
  });
  it('database refuses owner/admin defaults and isolates auth tables', async () => {
    for (const role of ['owner', 'admin'])
      await expect(
        h.t.db.tenant(workspaceId, (tx) =>
          tx.execute(`update workspace_settings set sso_default_role = '${role}'`),
        ),
      ).rejects.toThrow();
    for (const table of ['auth_sso_domain', 'auth_sso_provider'])
      await expect(
        h.t.db.tenant(workspaceId, (tx) => tx.execute(`select * from ${table}`)),
      ).rejects.toThrow();
  });
});
