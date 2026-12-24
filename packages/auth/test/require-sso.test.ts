import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveSession } from '../src/session.js';
import * as ssoPolicy from '../src/sso.js';
import { lookupSso, ssoAccess, ssoRequirement } from '../src/sso.js';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';
import { emailSignIn, enroll, totp } from './two-factor-helpers.js';

const config = { issuer: 'https://idp.example.com', clientId: 'client' };
describe.skipIf(databaseUrl() === null)('required SSO', () => {
  let h: AuthHarness;
  let workspace: string;
  let other: string;
  let service: ReturnType<typeof ssoAccess>;
  const ids: Record<string, string> = {};
  const logs: string[] = [];
  beforeAll(async () => {
    h = await authHarness({ github: true, slack: true, log: (message) => logs.push(message) });
    workspace = await h.workspace('Required SSO');
    other = await h.workspace('Other workspace');
    vi.spyOn(h.auth, 'fetchOidc').mockResolvedValue(Response.json({ issuer: config.issuer }));
    service = ssoAccess(h.auth, { workspaceId: workspace, operator: true });
    await service.addDomain('acme.test');
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: true });
    await service.setProvider({ ...config, clientSecret: 'test-secret' });
    // Production refuses admin memberships. Include a legacy/foreign admin row
    // here to prove the break-glass predicate is exactly owner, never admin.
    await h.t.superuser.query('alter table auth_member drop constraint auth_member_role_known');
    const domains: Record<string, string> = {
      outside: 'elsewhere.test',
      subdomain: 'sub.acme.test',
      idn: 'ａｃｍｅ.test',
    };
    for (const role of [
      'owner',
      'admin',
      'member',
      'viewer',
      'other-owner',
      'outside',
      'subdomain',
      'idn',
    ]) {
      const domain = domains[role] ?? 'acme.test';
      const email = `${role}@${domain}`;
      const id = role === 'idn' ? 'z-last-international-account' : randomUUID();
      ids[role] = id;
      await h.auth.db
        .insert(schema.authUser)
        .values({ id, email, name: role, emailVerified: true });
      await h.auth.db.insert(schema.authMember).values({
        id: randomUUID(),
        userId: id,
        organizationId: role === 'other-owner' ? other : workspace,
        role:
          role === 'other-owner'
            ? 'owner'
            : ['owner', 'admin', 'member', 'viewer'].includes(role)
              ? role
              : 'member',
      });
    }
    // Fill the first page with unrelated international accounts. The affected
    // user above sorts after them and must be revoked on the next page.
    await h.t.superuser.query(`insert into auth_user (id, name, email)
      select 'idn-' || n, 'Other', n || '@éxample.test' from generate_series(1, 256) n`);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  const setRequired = (requireSso: boolean) =>
    service.setProvider({ ...config, enabled: true, requireSso });
  async function session(
    role: string,
    method: 'magic_link' | 'social' | 'sso' | null,
    ssoWorkspaceId: string | null,
    active = workspace,
  ) {
    const id = randomUUID();
    await h.auth.db.insert(schema.authSession).values({
      id,
      userId: ids[role] as string,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 86400_000),
      activeOrganizationId: active,
      authMethod: method,
      ssoWorkspaceId,
    });
    return id;
  }
  it('requires an enabled provider and verified domain, with an actionable conflict', async () => {
    await expect(service.setProvider({ ...config, requireSso: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      hint: expect.any(String),
    });
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: false });
    await expect(setRequired(true)).rejects.toMatchObject({
      code: 'CONFLICT',
      hint: expect.any(String),
    });
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: true });
  });
  it('supports the canonical IDN spelling on the owner recovery route', async () => {
    for (const [domain, status] of [
      ['xn--bcher-kva.test', 200],
      ['bücher.test', 400],
      ['acme.xn--p1ai', 400],
    ] as const) {
      expect(
        (await h.call('/auth/sign-in/magic-link', { body: { email: `owner@${domain}` } })).status,
      ).toBe(status);
    }
  });
  it('ends only affected sessions and counts rows, including SSO for another workspace', async () => {
    const ended = [
      await session('member', 'magic_link', null),
      await session('viewer', 'social', null),
      await session('admin', 'social', null),
      await session('other-owner', null, null),
      await session('member', 'sso', other),
      await session('idn', 'social', null),
    ];
    const kept = [
      await session('owner', 'magic_link', null),
      await session('outside', 'social', null),
      await session('subdomain', 'magic_link', null),
      await session('member', 'sso', workspace),
    ];
    expect(await setRequired(true)).toMatchObject({
      provider: { requireSso: true },
      sessionsEnded: ended.length,
    });
    const rows = await h.auth.db.select().from(schema.authSession);
    expect(rows.map((row) => row.id).sort()).toEqual(kept.sort());
    expect(await setRequired(true)).toMatchObject({ sessionsEnded: 0 });
    expect(await lookupSso(h.auth, 'unknown@acme.test')).toMatchObject({ required: true });
  });
  it('disconnects affected non-owners’ agent grants in every workspace, counting consents', async () => {
    await setRequired(false);
    const clientId = `https://client.example/${randomUUID()}`;
    await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    const grant = async (role: string, ws = workspace) => {
      const userId = ids[role] as string;
      const consent = randomUUID();
      const resources = [`${h.auth.publicUrl.replace(/\/$/, '')}/mcp/${ws}`];
      await h.auth.db.insert(schema.oauthConsent).values({
        id: consent,
        clientId,
        userId,
        resources,
        scopes: ['read'],
      });
      const refresh = randomUUID();
      await h.auth.db.insert(schema.oauthRefreshToken).values({
        id: refresh,
        token: randomUUID(),
        clientId,
        userId,
        resources,
        scopes: ['read'],
        expiresAt: new Date(Date.now() + 86400_000),
      });
      await h.auth.db.insert(schema.oauthAccessToken).values({
        id: randomUUID(),
        token: randomUUID(),
        clientId,
        userId,
        resources,
        refreshId: refresh,
        scopes: ['read'],
        expiresAt: new Date(Date.now() + 3600_000),
      });
      return userId;
    };
    const revoked = [await grant('member'), await grant('viewer', other), await grant('idn')];
    const kept = [await grant('owner'), await grant('outside'), await grant('subdomain')];
    const result = await setRequired(true);
    expect(result).toMatchObject({
      provider: { requireSso: true },
      agentConnectionsEnded: revoked.length,
    });
    const consents = await h.auth.db
      .select({ userId: schema.oauthConsent.userId })
      .from(schema.oauthConsent)
      .where(eq(schema.oauthConsent.clientId, clientId));
    expect(consents.map((row) => row.userId).sort()).toEqual([...kept].sort());
    for (const table of [schema.oauthAccessToken, schema.oauthRefreshToken]) {
      const rows = await h.auth.db
        .select({ userId: table.userId, revoked: table.revoked })
        .from(table)
        .where(eq(table.clientId, clientId));
      for (const row of rows)
        expect(row.revoked === null).toBe(kept.includes(row.userId as string));
      expect(rows.filter((row) => revoked.includes(row.userId as string))).toHaveLength(
        revoked.length,
      );
    }
    // Reapplying the policy removes a surviving social session while keeping
    // provider-bound sessions and post-SSO grants.
    const legacy = await session('idn', 'social', null);
    const valid = await session('idn', 'sso', workspace);
    await grant('idn');
    expect(await setRequired(true)).toMatchObject({ sessionsEnded: 1, agentConnectionsEnded: 0 });
    const remaining = await h.auth.db
      .select({ id: schema.authSession.id })
      .from(schema.authSession)
      .where(eq(schema.authSession.userId, ids.idn as string));
    expect(remaining.map((row) => row.id)).toContain(valid);
    expect(remaining.map((row) => row.id)).not.toContain(legacy);
    const consentsAfter = await h.auth.db
      .select()
      .from(schema.oauthConsent)
      .where(
        and(
          eq(schema.oauthConsent.clientId, clientId),
          eq(schema.oauthConsent.userId, ids.idn as string),
        ),
      );
    expect(consentsAfter).toHaveLength(1);
    for (const table of [schema.oauthAccessToken, schema.oauthRefreshToken]) {
      const grants = await h.auth.db
        .select({ revoked: table.revoked })
        .from(table)
        .where(and(eq(table.clientId, clientId), eq(table.userId, ids.idn as string)));
      expect(grants.filter((row) => row.revoked === null)).toHaveLength(1);
    }
    expect(await setRequired(true)).toMatchObject({ sessionsEnded: 0, agentConnectionsEnded: 0 });
  });
  /** The one row an affected request may add matches no link, names nobody and has expired. */
  const expectNoUsableToken = async (before: { id: string }[]) => {
    const known = new Set(before.map((row) => row.id));
    const added = (await h.auth.db.select().from(schema.authVerification)).filter(
      (row) => !known.has(row.id),
    );
    expect(added).toEqual([
      expect.objectContaining({
        identifier: expect.stringMatching(/^sso-required:[0-9a-f-]{36}$/),
        value: '{}',
        expiresAt: new Date(0),
      }),
    ]);
  };
  it.each(['owner', 'admin', 'member', 'viewer', 'other-owner', 'outside', 'subdomain'])(
    'policy and email substitution for %s',
    async (role) => {
      const [user] = await h.auth.db
        .select()
        .from(schema.authUser)
        .where(eq(schema.authUser.id, ids[role] as string));
      expect.assert(user);
      const affected = !['owner', 'outside', 'subdomain'].includes(role);
      expect(!!(await ssoRequirement(h.auth.db, user.email, user.id))).toBe(affected);
      expect(!!(await ssoRequirement(h.auth.db, user.email))).toBe(affected);
      const before = await h.auth.db.select().from(schema.authVerification);
      const linkCount = h.links.length;
      const result = await h.call('/auth/sign-in/magic-link', {
        body: { email: user.email, callbackURL: '/' },
      });
      expect(result).toMatchObject({
        status: 200,
        body: { status: true },
        cookies: [],
        location: null,
      });
      if (affected) {
        expect(h.links).toHaveLength(linkCount);
        await expectNoUsableToken(before);
        expect(logs.at(-1)).toContain('acme.test signs in with SSO');
        expect(logs.at(-1)).toContain('/auth/sso/start?providerId=');
      } else {
        expect(h.links).toHaveLength(linkCount + 1);
        const signed = await h.call(h.links.at(-1)?.url as string);
        expect(signed.location).not.toContain('SSO_REQUIRED');
        expect(
          await resolveSession(h.auth, new Headers({ cookie: jar([], signed.cookies).join('; ') })),
        ).not.toBeNull();
      }
    },
  );
  it('validates demo metadata identically for owners and affected addresses', async () => {
    const responses = [];
    for (const email of [
      'owner@acme.test',
      'member@acme.test',
      'unknown@acme.test',
      'outside@elsewhere.test',
    ]) {
      const response = await h.call('/auth/sign-in/magic-link', {
        body: { email, metadata: { demoWorkspaceId: 'not-configured' } },
      });
      responses.push({ status: response.status, body: response.body });
    }
    expect(responses[0]?.status).toBe(403);
    for (const response of responses) expect(response).toEqual(responses[0]);
  });
  it('substitutes for an unknown address with the identical response and no usable token', async () => {
    const before = await h.auth.db.select().from(schema.authVerification);
    expect(
      await h.call('/auth/sign-in/magic-link', { body: { email: 'unknown@acme.test' } }),
    ).toMatchObject({ status: 200, body: { status: true }, cookies: [], location: null });
    await expectNoUsableToken(before);
  });
  it('refuses a link issued before the switch without creating a session cookie', async () => {
    await setRequired(false);
    await h.call('/auth/sign-in/magic-link', {
      body: { email: 'member@acme.test', callbackURL: '/' },
    });
    const link = h.links.at(-1)?.url as string;
    await setRequired(true);
    const result = await h.call(link);
    expect(result.location).toContain('error=SSO_REQUIRED');
    expect(result.location).toContain('providerId=');
    expect(
      await resolveSession(h.auth, new Headers({ cookie: jar([], result.cookies).join('; ') })),
    ).toBeNull();
    expect(result.cookies.some((cookie) => /session_token=[^;]/.test(cookie))).toBe(false);
  });
  it.each(['github', 'slack'] as const)(
    'enforces %s for every non-owner, keeping owner break-glass',
    async (provider) => {
      for (const role of [
        'owner',
        'admin',
        'member',
        'viewer',
        'other-owner',
        'outside',
        'subdomain',
        'idn',
      ]) {
        const [user] = await h.auth.db
          .select({ email: schema.authUser.email })
          .from(schema.authUser)
          .where(eq(schema.authUser.id, ids[role] as string));
        expect.assert(user);
        const email = user.email;
        const start = await h.call('/auth/sign-in/social', {
          body: { provider, callbackURL: '/' },
        });
        expect(start.status).toBe(200);
        const state = new URL((start.body as { url: string }).url).searchParams.get(
          'state',
        ) as string;
        const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('access_token') || url.includes('openid.connect.token'))
            return Response.json({ access_token: 'fixture', token_type: 'bearer' });
          if (url.endsWith('/user/emails'))
            return Response.json([{ email, verified: true, primary: true }]);
          return Response.json({
            id: ids[role],
            sub: ids[role],
            'https://slack.com/user_id': ids[role],
            'https://slack.com/team_id': 'team',
            name: role,
            email,
            email_verified: true,
          });
        });
        try {
          const result = await h.call(
            `/auth/callback/${provider}?${new URLSearchParams({ code: 'fixture', state })}`,
            { cookies: jar([], start.cookies) },
          );
          const affected = !['owner', 'outside', 'subdomain'].includes(role);
          if (affected) {
            expect(result.location).toContain('error=SSO_REQUIRED');
            expect(result.cookies.some((cookie) => /session_token=[^;]/.test(cookie))).toBe(false);
          } else expect(result.location).not.toContain('error=');
        } finally {
          network.mockRestore();
        }
      }
    },
  );
  it('closes a policy change between the before hook and session insertion', async () => {
    await setRequired(false);
    await h.call('/auth/sign-in/magic-link', {
      body: { email: 'member@acme.test', callbackURL: '/' },
    });
    const link = h.links.at(-1)?.url as string;
    const policy = ssoPolicy.ssoRequirement;
    const probe = vi.spyOn(ssoPolicy, 'ssoRequirement').mockImplementationOnce(async (...args) => {
      const requirement = await policy(...args);
      await setRequired(true);
      return requirement;
    });
    try {
      const result = await h.call(link);
      expect(result.location).toContain('error=SSO_REQUIRED');
      expect(result.cookies.some((cookie) => /session_token=[^;]/.test(cookie))).toBe(false);
      const sessions = await h.auth.db
        .select()
        .from(schema.authSession)
        .where(eq(schema.authSession.userId, ids.member as string));
      expect(
        sessions.every((row) => row.authMethod === 'sso' && row.ssoWorkspaceId === workspace),
      ).toBe(true);
    } finally {
      probe.mockRestore();
    }
  });
  it('waits for an open policy transaction before completing sign-in', async () => {
    await setRequired(false);
    const writer = await h.t.superuser.connect();
    let signIn: ReturnType<typeof emailSignIn> | undefined;
    try {
      await writer.query('begin');
      const { rows } = await writer.query(
        "select pg_backend_pid() as pid from auth_sso_domain where domain = 'acme.test' for update",
      );
      signIn = emailSignIn(h, 'viewer@acme.test');
      await vi.waitFor(
        async () => {
          const waiting = await h.t.superuser.query(
            'select 1 from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))',
            [rows[0].pid],
          );
          expect(waiting.rowCount).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    } finally {
      await writer.query('rollback');
      writer.release();
    }
    const result = await signIn;
    expect(
      await resolveSession(h.auth, new Headers({ cookie: jar([], result.cookies).join('; ') })),
    ).not.toBeNull();
  });
  it('checks the current policy when a pending two-factor sign-in completes', async () => {
    await setRequired(false);
    const enrolled = await enroll(h, jar([], (await emailSignIn(h, 'member@acme.test')).cookies));
    const challenge = await emailSignIn(h, 'member@acme.test');
    expect(challenge.location).toContain('/two-factor');
    await setRequired(true);
    const result = await h.call('/auth/two-factor/verify-totp', {
      cookies: jar([], challenge.cookies),
      body: { code: totp(enrolled.totpURI) },
    });
    expect(result.location).toContain('error=SSO_REQUIRED');
    expect(
      await resolveSession(h.auth, new Headers({ cookie: jar([], result.cookies).join('; ') })),
    ).toBeNull();
  });
  it('keeps the configured domain on an OIDC policy update with multiple verified domains', async () => {
    await service.addDomain('another.test');
    await h.auth.db
      .update(schema.authSsoDomain)
      .set({ domainVerified: true })
      .where(eq(schema.authSsoDomain.domain, 'another.test'));
    expect((await setRequired(false)).provider).toMatchObject({
      domain: 'acme.test',
      requireSso: false,
    });
    await service.removeDomain('another.test');
  });
  it('ends only the removed membership workspace sessions', async () => {
    const removed = await session('member', 'sso', workspace);
    const kept = await session('member', 'sso', workspace, other);
    await h.auth.db
      .delete(schema.authMember)
      .where(
        and(
          eq(schema.authMember.userId, ids.member as string),
          eq(schema.authMember.organizationId, workspace),
        ),
      );
    const rows = await h.auth.db.select().from(schema.authSession);
    expect(rows.some((row) => row.id === removed)).toBe(false);
    expect(rows.some((row) => row.id === kept)).toBe(true);
  });
  it('auto-clears on disable, unverify and provider removal; re-enabling does not restore it', async () => {
    await service.setProvider({ ...config, enabled: false });
    expect((await service.getProvider()).provider?.requireSso).toBe(false);
    await service.setProvider({ ...config, enabled: true });
    expect((await service.getProvider()).provider?.requireSso).toBe(false);
    await setRequired(true);
    await h.auth.db.update(schema.authSsoProvider).set({ domainVerified: false });
    expect((await service.getProvider()).provider?.requireSso).toBe(false);
    await setRequired(true);
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: false });
    expect((await service.getProvider()).provider).toMatchObject({
      requireSso: false,
      status: 'pending',
    });
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: true });
    await h.auth.db.update(schema.authSsoProvider).set({ domainVerified: true });
    await setRequired(true);
    // A provider-dependent domain still cannot be removed (ADR 0050).
    await expect(service.removeDomain('acme.test')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await service.getProvider()).provider?.requireSso).toBe(true);
    await service.removeProvider();
    expect((await service.getProvider()).provider).toBeNull();
    expect(await ssoRequirement(h.auth.db, 'member@acme.test')).toBeNull();
  });
});
