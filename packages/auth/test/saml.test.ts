import { randomUUID } from 'node:crypto';
import { needsWorkspaceFactor, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { memberRole, resolveSession } from '../src/session.js';
import { hasSamlProvider, lookupSso, ssoAccess } from '../src/sso.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';
import {
  fixture,
  idpMetadata,
  mockSamlIdp,
  type ResponseOptions,
  samlResponse,
} from './saml-idp.js';
import { emailSignIn, enroll } from './two-factor-helpers.js';

describe.skipIf(databaseUrl() === null)('enterprise SAML', () => {
  let h: AuthHarness;
  let idp: Awaited<ReturnType<typeof mockSamlIdp>>;
  let workspaceId: string;
  let service: ReturnType<typeof ssoAccess>;
  let providerId: string;
  let spMetadata: string;
  beforeAll(async () => {
    idp = await mockSamlIdp();
    h = await authHarness({ ssoTestTrustedOrigin: idp.origin });
    workspaceId = await h.workspace('SAML');
    let txt = '';
    service = ssoAccess(h.auth, { workspaceId, operator: true, resolveTxt: async () => [[txt]] });
    txt = (await service.addDomain('acme.test')).domains[0]?.txt.value ?? '';
    const metadata = vi.spyOn(h.auth, 'fetchSamlMetadata');
    await expect(
      service.setProvider({ protocol: 'saml', metadataUrl: `${idp.origin}/metadata` }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    expect(metadata).not.toHaveBeenCalled();
    metadata.mockRestore();
    await service.verifyDomain('acme.test');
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
    const fetcher = h.auth.fetchSamlMetadata.bind(h.auth);
    const fetchSpy = vi.spyOn(h.auth, 'fetchSamlMetadata').mockImplementation(async (...args) => {
      expect(transactionOpen).toBe(false);
      return fetcher(...args);
    });
    const result = await service.setProvider({
      protocol: 'saml',
      metadataUrl: `${idp.origin}/metadata`,
      enabled: true,
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    fetchSpy.mockRestore();
    transactionSpy.mockRestore();
    expect(result.provider?.enabled).toBe(false);
    providerId = result.provider?.providerId ?? '';
    const response = await h.auth.handler(new Request(result.provider?.saml?.metadataUrl ?? ''));
    expect(response.status).toBe(200);
    spMetadata = await response.text();
    expect(spMetadata).toContain(result.provider?.saml?.acsUrl);
    expect(spMetadata).not.toContain('SingleLogoutService');
  });
  afterAll(async () => {
    await h?.close();
    await idp?.close();
  });
  let browserCookies: string[] = [];
  async function start() {
    const started = await h.call('/auth/sign-in/sso', { body: { providerId, callbackURL: '/' } });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    browserCookies = jar([], started.cookies);
    return started.body as { url: string; samlPost?: { SAMLRequest: string; RelayState: string } };
  }
  async function post(response: Awaited<ReturnType<typeof samlResponse>>) {
    // The API's same-origin form handoff restores the initiating browser cookie.
    return h.auth.handler(
      new Request(response.acs, {
        method: 'POST',
        headers: {
          origin: PUBLIC_URL,
          cookie: browserCookies.join('; '),
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          SAMLResponse: response.SAMLResponse,
          RelayState: response.RelayState,
        }),
      }),
    );
  }
  async function signIn(opts: ResponseOptions = {}) {
    return post(await samlResponse(spMetadata, await start(), opts));
  }
  async function session(response: Response) {
    expect(response.status).toBe(302);
    // The plugin answers with the relative callback path; the browser resolves
    // it against the ACS, which is this origin.
    expect(new URL(response.headers.get('location') ?? '', PUBLIC_URL).href).toBe(`${PUBLIC_URL}/`);
    expect(
      response.headers
        .getSetCookie()
        .some((c) => c.includes('session_token=') && /SameSite=Lax/i.test(c)),
    ).toBe(true);
    const principal = await resolveSession(
      h.auth,
      new Headers({ cookie: jar([], response.headers.getSetCookie()).join('; ') }),
    );
    expect.assert(principal);
    expect(principal.authMethod).toBe('sso');
    expect(principal.ssoWorkspaceId).toBe(workspaceId);
    return principal;
  }
  it('requires an enabled SAML provider and retains valid workspace SSO sessions', async () => {
    await expect(service.setProvider({ protocol: 'saml', requireSso: true })).rejects.toMatchObject(
      { code: 'CONFLICT' },
    );
    await service.setProvider({ protocol: 'saml', enabled: true, requireSso: true });
    const person = await session(await signIn({ email: 'required@acme.test' }));
    expect(person.ssoWorkspaceId).toBe(workspaceId);
    expect((await service.setProvider({ protocol: 'saml', requireSso: true })).sessionsEnded).toBe(
      0,
    );
    await service.setProvider({ protocol: 'saml', enabled: false });
    expect((await service.getProvider()).provider?.requireSso).toBe(false);
  });
  it('accepts a browser-bound form POST and JIT provisions at the default role', async () => {
    await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ ssoDefaultRole: 'viewer' })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { ssoDefaultRole: 'viewer' },
        }),
    );
    const person = await session(await signIn());
    expect(await memberRole(h.auth, person.userId, workspaceId)).toBe('viewer');
    expect(person.workspaceId).toBe(workspaceId);
    const [account] = await h.t.system
      .select()
      .from(schema.authAccount)
      .where(eq(schema.authAccount.userId, person.userId));
    expect(account).toMatchObject({ providerId, accountId: 'person@acme.test' });
    expect(await lookupSso(h.auth, 'person@acme.test')).toEqual({ sso: false });
    await service.setProvider({ protocol: 'saml', enabled: true, displayName: 'Acme Login' });
    expect(await lookupSso(h.auth, 'unknown@acme.test')).toMatchObject({
      sso: true,
      displayName: 'Acme Login',
    });
  });
  it('uses the metadata existence rule for tile bounces, including hidden providers', async () => {
    await service.setProvider({ protocol: 'saml', enabled: false });
    try {
      expect(await hasSamlProvider(h.auth, providerId)).toBe(true);
    } finally {
      await service.setProvider({ protocol: 'saml', enabled: true });
    }
    expect(await hasSamlProvider(h.auth, 'missing')).toBe(false);
    expect(await hasSamlProvider(h.auth, '../invalid')).toBe(false);
  });
  it.each([10, 16])(
    'keeps request and relay state for fifteen minutes: %i minutes',
    async (minutes) => {
      const now = Date.now();
      const started = await start();
      const rows = await h.t.system.select().from(schema.authVerification);
      const url = new URL(started.url);
      const relay = url.searchParams.get('RelayState');
      const state = rows.find((row) => row.identifier === `auth-state:${relay}`);
      expect.assert(state);
      expect(state.expiresAt.getTime() - now).toBeGreaterThanOrEqual(15 * 60_000);
      expect(JSON.parse(state.value).expiresAt - now).toBeGreaterThanOrEqual(15 * 60_000);
      // Mock Date only, leaving database/socket timers running. Mint the assertion
      // at callback time, as an IdP completing enrolment would.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now + minutes * 60_000);
      try {
        const response = await post(await samlResponse(spMetadata, started));
        if (minutes === 10) await session(response);
        else {
          const location = new URL(response.headers.get('location') ?? '', PUBLIC_URL);
          expect(location.pathname).toBe('/');
          expect(location.searchParams.get('error')).toBe('sso_request_expired');
          expect(location.searchParams.get('providerId')).toBe(providerId);
          expect(response.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(
            false,
          );
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('sets the signed relay cookie to fifteen minutes', async () => {
    const started = await h.call('/auth/sign-in/sso', { body: { providerId, callbackURL: '/' } });
    expect(started.cookies.find((cookie) => cookie.includes('relay_state='))).toMatch(
      /Max-Age=900/i,
    );
  });
  it('maps expired relay state even when the AuthnRequest remains live', async () => {
    const started = await start();
    const relay = new URL(started.url).searchParams.get('RelayState');
    const [state] = await h.t.system
      .select()
      .from(schema.authVerification)
      .where(eq(schema.authVerification.identifier, `auth-state:${relay}`));
    expect.assert(state);
    await h.t.system
      .update(schema.authVerification)
      .set({
        value: JSON.stringify({ ...JSON.parse(state.value), expiresAt: Date.now() - 1 }),
      })
      .where(eq(schema.authVerification.id, state.id));
    const response = await post(await samlResponse(spMetadata, started));
    expect(response.headers.get('location')).toBe(
      `${PUBLIC_URL}/?error=sso_request_expired&providerId=${providerId}`,
    );
  });
  it('binds a stored request to its own relay state', async () => {
    const first = await samlResponse(spMetadata, await start());
    const second = await samlResponse(spMetadata, await start());
    const response = await post({ ...first, RelayState: second.RelayState });
    expect(response.headers.get('location')).toContain('error=sso_request_expired');
    expect(response.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
  });
  it('requires the initiating browser state before issuing a session', async () => {
    const reply = await samlResponse(spMetadata, await start());
    browserCookies = [];
    const result = await post(reply);
    expect(result.headers.getSetCookie().some((cookie) => cookie.includes('session_token='))).toBe(
      false,
    );
    expect(result.headers.get('location')).toContain('error=');
  });
  it('accepts a signed assertion without a response signature', async () => {
    await session(await signIn({ email: 'assertion@acme.test', assertionSigned: true }));
  });
  it('links an existing member and retains their role', async () => {
    await emailSignIn(h, 'existing@acme.test');
    const userId = await h.joinWorkspace('existing@acme.test', workspaceId, 'owner');
    const person = await session(await signIn({ email: 'existing@acme.test' }));
    expect(person.userId).toBe(userId);
    expect(person.role).toBe('owner');
  });
  it('maps the email attribute while retaining the stable NameID account key', async () => {
    await service.setProvider({ protocol: 'saml', emailAttribute: 'mail' });
    const person = await session(
      await signIn({
        email: 'mapped@acme.test',
        nameId: 'opaque-stable-id',
        emailAttribute: 'mail',
      }),
    );
    expect(person.email).toBe('mapped@acme.test');
    const [account] = await h.t.system
      .select()
      .from(schema.authAccount)
      .where(eq(schema.authAccount.userId, person.userId));
    expect(account?.accountId).toBe('opaque-stable-id');
    await service.setProvider({ protocol: 'saml', emailAttribute: 'email' });
  });
  it.each([
    ['unsigned', { unsigned: true }],
    ['wrong cert', { wrongCert: true }],
    ['wrong audience', { audience: 'https://wrong.example/entity' }],
    ['wrong destination', { destination: 'https://wrong.example/acs' }],
    ['expired', { expiredMs: 3_600_000 }],
    ['expired ten seconds ago', { expiredMs: 10_000 }],
    ['missing timestamps', { missingTimestamps: true }],
    ['SHA-1', { sha1: true }],
    ['IdP initiated', { idpInitiated: true }],
  ] as const)('refuses %s before creating an account or session', async (_label, opts) => {
    const email = `invalid-${randomUUID()}@acme.test`;
    const response = await signIn({ ...opts, email });
    expect(response.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
    expect(response.status >= 400 || response.headers.get('location')?.includes('error=')).toBe(
      true,
    );
    expect(
      await h.t.system.select().from(schema.authUser).where(eq(schema.authUser.email, email)),
    ).toHaveLength(0);
  });
  it('names SHA-1 on the error page, since samlify does not check a POSTed algorithm', async () => {
    const response = await signIn({ sha1: true, email: `sha1-${randomUUID()}@acme.test` });
    expect(response.headers.get('location')).toBe(`${PUBLIC_URL}/?error=SAML_DEPRECATED_ALGORITHM`);
  });
  it('refuses response replay and assertion reuse with a fresh AuthnRequest', async () => {
    const assertionId = `_${randomUUID()}`;
    const response = await samlResponse(spMetadata, await start(), { assertionId });
    await session(await post(response));
    const replay = await post(response);
    expect(replay.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
    const reused = await signIn({ assertionId });
    expect(reused.headers.get('location')).toContain('replay_detected');
  });
  it.each([
    ['off-domain@other.test', 'SSO_DOMAIN_MISMATCH'],
    ['opaque-no-email', 'MISSING_SSO_EMAIL'],
    ['', 'MISSING_SSO_EMAIL'],
  ])('rejects identity %s with %s', async (email, code) => {
    const response = await signIn({ email });
    expect(response.headers.get('location')).toContain(`error=${code}`);
    if (code === 'SSO_DOMAIN_MISMATCH') {
      const location = new URL(response.headers.get('location') ?? '', PUBLIC_URL);
      expect(location.searchParams.get('ssoDomain')).toBe('acme.test');
      expect(location.searchParams.get('providerId')).toBe(providerId);
      expect(location.href).not.toContain(email);
    }
    expect(response.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false);
  });
  it('guards a domain revoked between initiation and ACS', async () => {
    const response = await samlResponse(spMetadata, await start());
    await h.t.system
      .update(schema.authSsoProvider)
      .set({ domainVerified: false })
      .where(eq(schema.authSsoProvider.providerId, providerId));
    try {
      expect((await post(response)).headers.get('location')).toBe(
        `${PUBLIC_URL}/?error=UNVERIFIED_SSO_DOMAIN`,
      );
    } finally {
      await h.t.system
        .update(schema.authSsoProvider)
        .set({ domainVerified: true })
        .where(eq(schema.authSsoProvider.providerId, providerId));
    }
  });
  it('skips two-factor only for the SAML workspace', async () => {
    const email = 'factor@acme.test';
    await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const other = await h.workspace('Other factor workspace');
    await h.joinWorkspace(email, other, 'member');
    // Both workspaces require a factor, so only the SSO exemption separates them.
    for (const id of [workspaceId, other])
      await h.t.db.tenant(id, (tx) =>
        tx
          .insert(schema.workspaceSettings)
          .values({ requireTwoFactor: true })
          .onConflictDoUpdate({
            target: schema.workspaceSettings.workspaceId,
            set: { requireTwoFactor: true },
          }),
      );
    const principal = await session(await signIn({ email }));
    expect(await needsWorkspaceFactor(h.t.db, principal, workspaceId)).toBe(false);
    expect(await needsWorkspaceFactor(h.t.db, principal, other)).toBe(true);
    expect(principal.workspaceId).toBeNull();
  });
  it('does not weaken origin checking on another authenticated route', async () => {
    const cookies = jar([], (await signIn()).headers.getSetCookie());
    const response = await h.call('/auth/sign-out', {
      method: 'POST',
      cookies,
      origin: 'https://evil.example',
      body: {},
    });
    expect(response.status).toBe(403);
  });
  it('keeps bare ACS, SLO, logout and raw management closed; metadata requires an existing SAML provider', async () => {
    const cookies = jar([], (await signIn({ email: 'existing@acme.test' })).headers.getSetCookie());
    for (const path of [
      '/sso/saml2/sp/acs',
      `/sso/saml2/sp/slo/${providerId}`,
      '/sso/saml2/sp/slo',
      `/sso/saml2/logout/${providerId}`,
      '/sso/register',
      '/sso/update-provider',
      '/sso/delete-provider',
      '/sso/request-domain-verification',
      '/sso/verify-domain',
    ]) {
      const response = await h.call(`/auth${path}`, {
        method: 'POST',
        cookies,
        body: { providerId, SAMLResponse: 'invalid' },
      });
      expect(response.status, path).toBeGreaterThanOrEqual(400);
    }
    expect((await h.call('/auth/sso/saml2/sp/metadata?providerId=missing')).status).toBe(404);
    expect((await h.call('/auth/sso/saml2/sp/metadata')).status).toBeGreaterThanOrEqual(400);
  });
  it('can hide discovery after the saved certificate expires', async () => {
    const info = (await service.getProvider()).provider?.saml?.certificates[0];
    expect.assert(info);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(info.expiresAt) + 1);
    try {
      expect(
        (await service.setProvider({ protocol: 'saml', enabled: false })).provider?.enabled,
      ).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
  it('diagnoses and refreshes metadata without changing the provider ID; rejects entity and protocol changes', async () => {
    expect(await service.testProvider()).toMatchObject({
      protocol: 'saml',
      issuerMatch: true,
      signInUrl: `${PUBLIC_URL}/auth/sso/start?providerId=${providerId}`,
    });
    idp.setXml(idpMetadata(idp.origin, fixture('other-cert')));
    const refreshed = await service.setProvider({ protocol: 'saml', refreshMetadata: true });
    expect(refreshed.provider?.providerId).toBe(providerId);
    expect(refreshed.provider?.saml?.lastRefreshedAt).toBeTruthy();
    idp.setXml(
      idpMetadata(idp.origin).replace(
        'https://idp.acme.test/entity',
        'https://idp.acme.test/new-entity',
      ),
    );
    await expect(
      service.setProvider({ protocol: 'saml', refreshMetadata: true }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      service.setProvider({
        issuer: 'https://oidc.example.com',
        clientId: 'test',
        clientSecret: 'test',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    idp.setXml(idpMetadata(idp.origin));
    await service.setProvider({ protocol: 'saml', refreshMetadata: true });
    await session(await signIn());
  });
  it('initiates with HTTP-POST for an IdP with no redirect binding', async () => {
    idp.setXml(idpMetadata(idp.origin).replaceAll('HTTP-Redirect', 'HTTP-POST'));
    await service.setProvider({ protocol: 'saml', refreshMetadata: true });
    const started = await start();
    expect(started.samlPost?.SAMLRequest).toBeTruthy();
    expect(started.url).toBe(`${idp.origin}/sso`);
    await session(await post(await samlResponse(spMetadata, started)));
  });
});
