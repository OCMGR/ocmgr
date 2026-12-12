import { randomUUID } from 'node:crypto';
import { needsWorkspaceFactor, schema } from '@ocmgr/db';
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { listWorkspaceMembers, resolveSession } from '../src/session.js';
import * as ssoPolicy from '../src/sso.js';
import { resetUserTwoFactor } from '../src/two-factor-reset.js';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';
import { VirtualPasskey } from './passkey-authenticator.js';
import { emailSignIn, enroll, totp } from './two-factor-helpers.js';

describe.skipIf(databaseUrl() === null)('passkey ceremonies through the real auth handler', () => {
  let h: AuthHarness;
  const diagnostics: string[] = [];
  beforeAll(async () => {
    h = await authHarness({
      log: (message, fields) => diagnostics.push(JSON.stringify({ message, fields })),
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  const session = (cookies: string[]) =>
    resolveSession(h.auth, new Headers({ cookie: cookies.join('; ') }));
  async function register(cookies: string[], key = new VirtualPasskey(), changes = {}) {
    const options = await h.call('/auth/passkey/generate-register-options', { cookies });
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({
      rp: { id: 'ocmgr.test', name: 'Datum' },
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
    });
    const response = key.registration(
      options.body as Parameters<VirtualPasskey['registration']>[0],
      changes,
    );
    const result = await h.call('/auth/passkey/verify-registration', {
      cookies: jar(cookies, options.cookies),
      body: { response },
    });
    return { key, result, response, cookies: jar(cookies, result.cookies) };
  }
  async function authenticate(key: VirtualPasskey, changes = {}) {
    const options = await h.call('/auth/passkey/generate-authenticate-options');
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({ userVerification: 'required', rpId: 'ocmgr.test' });
    expect((options.body as { allowCredentials?: unknown[] }).allowCredentials ?? []).toEqual([]);
    const response = key.assertion(options.body as { challenge: string }, changes);
    const cookies = jar([], options.cookies);
    const result = await h.call('/auth/passkey/verify-authentication', {
      cookies,
      body: { response },
    });
    return { result, response, cookies };
  }
  it('registers, creates encrypted recovery codes once, signs in with assurance and exposes counts only', async () => {
    const email = 'passkey@example.test';
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    const workspaceId = await h.workspace('Passkeys');
    const userId = await h.joinWorkspace(email, workspaceId, 'owner');
    const first = await register(cookies);
    expect(first.result.status, JSON.stringify(first.result.body)).toBe(200);
    const codes = (first.result.body as { backupCodes: string[] }).backupCodes;
    expect(codes).toHaveLength(10);
    const second = await register(cookies);
    expect(second.result.status).toBe(200);
    expect(second.result.body).not.toHaveProperty('backupCodes');
    const [stored] = await h.auth.db
      .select()
      .from(schema.authTwoFactor)
      .where(eq(schema.authTwoFactor.userId, userId));
    expect(stored).toMatchObject({ secret: '', verified: false });
    expect(stored?.backupCodes).not.toContain(codes[0]);
    const signed = await authenticate(first.key);
    expect(signed.result.status).toBe(200);
    const human = await session(jar(signed.cookies, signed.result.cookies));
    expect(human).toMatchObject({
      authMethod: 'passkey',
      factorVerified: true,
      twoFactorEnabled: true,
      workspaceId,
    });
    await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ requireTwoFactor: true })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { requireTwoFactor: true },
        }),
    );
    expect(await needsWorkspaceFactor(h.t.db, human ?? {}, workspaceId)).toBe(false);
    expect(
      await needsWorkspaceFactor(h.t.db, { ...human, factorVerified: false }, workspaceId),
    ).toBe(true);
    expect((await listWorkspaceMembers(h.auth, workspaceId))[0]).toMatchObject({
      passkeys: 2,
      lastSignInMethod: 'passkey',
    });
    const listed = await h.call('/auth/passkey/list-user-passkeys', { cookies });
    expect(listed.body).toHaveLength(2);
    expect(JSON.stringify(listed.body)).not.toMatch(/publicKey|credentialID|userId|signature/);
    expect((await h.call('/auth/two-factor/status', { cookies })).body).toMatchObject({
      passkeys: 2,
      enabled: true,
      totpEnabled: false,
    });
    expect((await h.call('/auth/passkey/future-route', { body: {} })).status).toBe(403);
  });
  it('requires fresh registration/rename/removal and refuses duplicate, UV-less and wrong-origin registration', async () => {
    const cookies = jar([], (await emailSignIn(h, 'register@example.test')).cookies);
    const enrolled = await register(cookies);
    expect(enrolled.result.status).toBe(200);
    expect((await register(cookies, enrolled.key)).result.status).toBe(400);
    for (const changes of [
      { uv: false },
      { origin: 'https://evil.test' },
      { rpID: 'evil.test' },
      { rk: false },
    ])
      expect((await register(cookies, new VirtualPasskey(), changes)).result.status).toBe(400);
    // Password-manager passkeys leave credProps out; residentKey 'required' still holds.
    expect((await register(cookies, new VirtualPasskey(), { rk: null })).result.status).toBe(200);
    const human = await session(cookies);
    await h.auth.db
      .update(schema.authSession)
      .set({ createdAt: new Date(Date.now() - 601_000) })
      .where(eq(schema.authSession.id, human?.sessionId ?? ''));
    for (const path of [
      'generate-register-options',
      'verify-registration',
      'update-passkey',
      'delete-passkey',
    ]) {
      const response = await h.call(`/auth/passkey/${path}`, {
        cookies,
        ...(path.startsWith('generate')
          ? {}
          : { body: { id: 'x', name: 'Renamed', response: enrolled.response } }),
      });
      expect(response.status).toBe(403);
      expect(response.body).toMatchObject({ code: 'FRESH_SESSION_REQUIRED' });
    }
  });
  it('refuses wrong origin, RP, UV, user handle, cookie, replay and expired sign-in challenges', async () => {
    const registered = await register(
      jar([], (await emailSignIn(h, 'negative@example.test')).cookies),
    );
    for (const changes of [
      { origin: 'https://evil.test' },
      { rpID: 'evil.test' },
      { uv: false },
      { userHandle: 'another-user' },
    ])
      expect((await authenticate(registered.key, changes)).result.status).toBe(400);
    const valid = await authenticate(registered.key);
    expect(valid.result.status).toBe(200);
    expect(
      (
        await h.call('/auth/passkey/verify-authentication', {
          cookies: valid.cookies,
          body: { response: valid.response },
        })
      ).status,
    ).toBe(400);
    let options = await h.call('/auth/passkey/generate-authenticate-options');
    const response = registered.key.assertion(options.body as { challenge: string });
    expect(
      (await h.call('/auth/passkey/verify-authentication', { body: { response } })).status,
    ).toBe(400);
    options = await h.call('/auth/passkey/generate-authenticate-options');
    await h.auth.db
      .update(schema.authVerification)
      .set({ expiresAt: new Date(0) })
      .where(like(schema.authVerification.identifier, 'passkey-authenticate:%'));
    expect(
      (
        await h.call('/auth/passkey/verify-authentication', {
          cookies: jar([], options.cookies),
          body: { response: registered.key.assertion(options.body as { challenge: string }) },
        })
      ).status,
    ).toBe(400);
  });
  it('challenges a passkey-only email user, shares failure budgets, binds credentials to the user and trusts the browser', async () => {
    const email = 'factor-key@example.test';
    const workspaceId = await h.workspace('Passkey challenge workspace');
    const own = await register(jar([], (await emailSignIn(h, email)).cookies));
    await h.joinWorkspace(email, workspaceId);
    const other = await register(jar([], (await emailSignIn(h, 'other-key@example.test')).cookies));
    let pending = jar([], (await emailSignIn(h, email)).cookies);
    expect(await session(pending)).toBeNull();
    expect((await h.call('/auth/two-factor/status', { cookies: pending })).body).toEqual({
      passkeys: 1,
      totpEnabled: false,
    });
    expect(
      (await h.call('/auth/two-factor/verify-totp', { cookies: pending, body: { code: '123456' } }))
        .body,
    ).toMatchObject({ code: 'TOTP_NOT_ENABLED' });
    for (let i = 0; i < 4; i++) {
      const options = await h.call('/auth/two-factor/passkey/options', {
        cookies: pending,
        body: {},
      });
      expect(options.status).toBe(200);
      expect(
        (options.body as { allowCredentials: { id: string }[] }).allowCredentials.map((c) => c.id),
      ).toEqual([own.key.id]);
      pending = jar(pending, options.cookies);
      const response = await h.call('/auth/two-factor/passkey/verify', {
        cookies: pending,
        body: { response: other.key.assertion(options.body as { challenge: string }) },
      });
      expect(response.status).toBe(400);
    }
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: pending,
          body: { code: 'wrong' },
        })
      ).status,
    ).toBe(401);
    const exhausted = await h.call('/auth/two-factor/passkey/options', {
      cookies: pending,
      body: {},
    });
    expect(
      (
        await h.call('/auth/two-factor/passkey/verify', {
          cookies: jar(pending, exhausted.cookies),
          body: { response: own.key.assertion(exhausted.body as { challenge: string }) },
        })
      ).status,
    ).toBe(400);
    pending = jar([], (await emailSignIn(h, email)).cookies);
    const options = await h.call('/auth/two-factor/passkey/options', {
      cookies: pending,
      body: {},
    });
    const verified = await h.call('/auth/two-factor/passkey/verify', {
      cookies: jar(pending, options.cookies),
      body: {
        response: own.key.assertion(options.body as { challenge: string }),
        trustDevice: true,
      },
    });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(await session(jar(pending, verified.cookies))).toMatchObject({
      authMethod: 'magic_link',
      factorVerified: true,
      workspaceId,
    });
    const trust = jar([], verified.cookies).filter((cookie) => cookie.includes('trust_device='));
    expect(trust).toHaveLength(1);
    expect(await session(jar([], (await emailSignIn(h, email, trust)).cookies))).toMatchObject({
      factorVerified: true,
    });
  });
  it('keeps either factor, clears the last factor, and resets passkeys and sessions with audited counts', async () => {
    const email = 'lifecycle@example.test';
    let cookies = jar([], (await emailSignIn(h, email)).cookies);
    const workspaceId = await h.workspace('Lifecycle');
    const userId = await h.joinWorkspace(email, workspaceId, 'owner');
    const first = await register(cookies);
    const second = await register(cookies);
    const saved = (first.result.body as { backupCodes: string[] }).backupCodes;
    // Even an abandoned setup must leave previously issued recovery codes usable.
    const pending = await h.call('/auth/two-factor/enable', { cookies, body: {} });
    expect(pending.body).toMatchObject({ backupCodes: saved });
    const challenge = jar([], (await emailSignIn(h, email)).cookies);
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: challenge,
          body: { code: saved[0] },
        })
      ).status,
    ).toBe(200);
    const retry = await h.call('/auth/two-factor/enable', { cookies, body: {} });
    const setup = retry.body as { totpURI: string; backupCodes: string[] };
    expect(setup.backupCodes).toEqual(saved.slice(1));
    const verified = await h.call('/auth/two-factor/verify-totp', {
      cookies,
      body: { code: totp(setup.totpURI) },
    });
    expect(verified.status).toBe(200);
    cookies = jar(cookies, verified.cookies);
    expect((await h.call('/auth/two-factor/disable', { cookies, body: {} })).status).toBe(200);
    expect((await session(cookies))?.twoFactorEnabled).toBe(true);
    for (const [i, item] of [first, second].entries()) {
      const id = (item.result.body as { passkey: { id: string } }).passkey.id;
      expect((await h.call('/auth/passkey/delete-passkey', { cookies, body: { id } })).status).toBe(
        200,
      );
      expect((await session(cookies))?.twoFactorEnabled).toBe(i === 0);
    }
    await register(cookies);
    expect(await resetUserTwoFactor(h.t.db, { workspaceId, ownerId: userId, userId })).toEqual({
      reset: true,
      passkeysRemoved: 1,
    });
    expect(await session(cookies)).toBeNull();
    expect(
      await h.auth.db
        .select()
        .from(schema.authPasskey)
        .where(eq(schema.authPasskey.userId, userId)),
    ).toEqual([]);
    const audit = await h.t.db.tenant(workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'workspace_user.two_factor_reset')),
    );
    expect(audit.at(-1)?.after).toEqual({ passkeysRemoved: 1 });
  });
  it('expires registration and factor challenges, spends replay failures and enforces account lockout', async () => {
    const email = 'expiry-factor@example.test';
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    const registered = await register(cookies);
    const registration = await h.call('/auth/passkey/generate-register-options', { cookies });
    await h.auth.db
      .update(schema.authVerification)
      .set({ expiresAt: new Date(0) })
      .where(like(schema.authVerification.identifier, 'passkey-register:%'));
    const unused = new VirtualPasskey();
    expect(
      (
        await h.call('/auth/passkey/verify-registration', {
          cookies: jar(cookies, registration.cookies),
          body: {
            response: unused.registration(
              registration.body as Parameters<VirtualPasskey['registration']>[0],
            ),
          },
        })
      ).status,
    ).toBe(400);
    const person = await session(cookies);
    let pending = jar([], (await emailSignIn(h, email)).cookies);
    const options = await h.call('/auth/two-factor/passkey/options', {
      cookies: pending,
      body: {},
    });
    pending = jar(pending, options.cookies);
    await h.auth.db
      .update(schema.authVerification)
      .set({ expiresAt: new Date(0) })
      .where(like(schema.authVerification.identifier, 'passkey-factor:%'));
    const response = registered.key.assertion(options.body as { challenge: string });
    expect(
      (await h.call('/auth/two-factor/passkey/verify', { cookies: pending, body: { response } }))
        .status,
    ).toBe(400);
    expect(
      (await h.call('/auth/two-factor/passkey/verify', { cookies: pending, body: { response } }))
        .status,
    ).toBe(400);
    expect(
      (
        await h.auth.db
          .select()
          .from(schema.authTwoFactor)
          .where(eq(schema.authTwoFactor.userId, person?.userId ?? ''))
      )[0]?.failedVerificationCount,
    ).toBe(2);
    await h.auth.db
      .update(schema.authTwoFactor)
      .set({ failedVerificationCount: 9 })
      .where(eq(schema.authTwoFactor.userId, person?.userId ?? ''));
    const fresh = await h.call('/auth/two-factor/passkey/options', { cookies: pending, body: {} });
    expect(
      (
        await h.call('/auth/two-factor/passkey/verify', {
          cookies: jar(pending, fresh.cookies),
          body: {
            response: registered.key.assertion(fresh.body as { challenge: string }, { uv: false }),
          },
        })
      ).status,
    ).toBe(400);
    pending = jar([], (await emailSignIn(h, email)).cookies);
    const locked = await h.call('/auth/two-factor/passkey/options', { cookies: pending, body: {} });
    expect(
      (
        await h.call('/auth/two-factor/passkey/verify', {
          cookies: jar(pending, locked.cookies),
          body: { response: registered.key.assertion(locked.body as { challenge: string }) },
        })
      ).status,
    ).toBe(429);
  });
  it('refuses and logs counter rollback without credential material', async () => {
    const registered = await register(
      jar([], (await emailSignIn(h, 'counter@example.test')).cookies),
    );
    expect((await authenticate(registered.key)).result.status).toBe(200);
    expect((await authenticate(registered.key, { counter: 1 })).result.status).toBe(400);
    const warning = diagnostics.find((line) => line.includes('Passkey counter rollback refused'));
    expect(warning).toBeDefined();
    expect(warning).not.toContain(registered.key.id);
    expect(warning).not.toContain(registered.key.userHandle);
    expect(warning).not.toContain(registered.key.publicKey().toString('base64url'));
  });
  it('retains verified TOTP when the last passkey is removed', async () => {
    const email = 'totp-remains@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const registered = await register(factor.cookies);
    expect(registered.result.body).not.toHaveProperty('backupCodes');
    const id = (registered.result.body as { passkey: { id: string } }).passkey.id;
    expect(
      (await h.call('/auth/passkey/delete-passkey', { cookies: factor.cookies, body: { id } }))
        .status,
    ).toBe(200);
    expect(
      (await h.call('/auth/two-factor/status', { cookies: factor.cookies })).body,
    ).toMatchObject({ enabled: true, totpEnabled: true, passkeys: 0, backupCodesRemaining: 10 });
  });
  it('authorizes only one first enrollment when two fresh sessions register concurrently', async () => {
    const email = 'parallel-passkeys@example.test';
    const sessions = [
      jar([], (await emailSignIn(h, email)).cookies),
      jar([], (await emailSignIn(h, email)).cookies),
    ];
    const registrations = await Promise.all(
      sessions.map(async (cookies) => {
        const options = await h.call('/auth/passkey/generate-register-options', { cookies });
        expect(options.status).toBe(200);
        return {
          cookies: jar(cookies, options.cookies),
          body: {
            response: new VirtualPasskey().registration(
              options.body as Parameters<VirtualPasskey['registration']>[0],
            ),
          },
        };
      }),
    );
    const results = await Promise.all(
      registrations.map((input) => h.call('/auth/passkey/verify-registration', input)),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([200, 403]);
    expect(results.find(({ status }) => status === 403)?.body).toMatchObject({
      code: 'FRESH_SESSION_REQUIRED',
    });
  });
  it('allows an unaffected fresh SSO session to register a first passkey', async () => {
    const email = 'first-sso-key@example.test';
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    const workspaceId = await h.workspace('First passkey via SSO');
    const userId = await h.joinWorkspace(email, workspaceId);
    await h.auth.db
      .update(schema.authSession)
      .set({ authMethod: 'sso', ssoWorkspaceId: workspaceId })
      .where(eq(schema.authSession.userId, userId));
    expect((await register(cookies)).result.status).toBe(200);
    expect(await session(cookies)).toMatchObject({ factorVerified: true });
  });
  it('honours passkey removal while a direct sign-in is completing', async () => {
    const email = 'retired-key@example.test';
    const owner = jar([], (await emailSignIn(h, email)).cookies);
    const { key, result } = await register(owner);
    const id = (result.body as { passkey: { id: string } }).passkey.id;
    const original = ssoPolicy.ssoRequirement;
    const probe = vi.spyOn(ssoPolicy, 'ssoRequirement').mockImplementationOnce(async (...args) => {
      expect(
        (await h.call('/auth/passkey/delete-passkey', { cookies: owner, body: { id } })).status,
      ).toBe(200);
      return original(...args);
    });
    try {
      const signIn = await authenticate(key);
      expect(signIn.result.status).toBe(401);
      expect(await session(jar(signIn.cookies, signIn.result.cookies))).toBeNull();
    } finally {
      probe.mockRestore();
    }
  });
  it('Require SSO refuses passkey sign-in and registration for non-owners, preserving owner break-glass', async () => {
    const workspaceId = await h.workspace('Required passkey SSO');
    const entries = [];
    for (const role of ['owner', 'member'] as const) {
      const email = `${role}@passkey-sso.test`;
      const cookies = jar([], (await emailSignIn(h, email)).cookies);
      const userId = await h.joinWorkspace(email, workspaceId, role);
      const registered = await register(cookies);
      entries.push({ role, cookies, userId, key: registered.key });
    }
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: workspaceId,
      domain: 'passkey-sso.test',
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: 'passkey-sso',
      issuer: 'https://idp.test',
      organizationId: workspaceId,
      domain: 'passkey-sso.test',
      domainVerified: true,
      enabled: true,
      requireSso: true,
    });
    for (const entry of entries) {
      const auth = await authenticate(entry.key);
      if (entry.role === 'owner') {
        expect(auth.result.status).toBe(200);
        expect((await register(entry.cookies)).result.status).toBe(200);
      } else {
        expect(auth.result.location).toContain('error=SSO_REQUIRED');
        expect(await session(jar(auth.cookies, auth.result.cookies))).toBeNull();
        // Existing SSO sessions are also refused registration while affected.
        await h.auth.db
          .update(schema.authSession)
          .set({ authMethod: 'sso', ssoWorkspaceId: workspaceId, factorVerified: false })
          .where(eq(schema.authSession.userId, entry.userId));
        expect(
          await h.call('/auth/passkey/generate-register-options', { cookies: entry.cookies }),
        ).toMatchObject({ status: 403, body: { code: 'SSO_REQUIRED' } });
        await h.auth.db
          .update(schema.authSsoProvider)
          .set({ requireSso: false })
          .where(eq(schema.authSsoProvider.providerId, 'passkey-sso'));
        // This account already has a factor. The new passkey would be a
        // cell-wide sign-in credential, so SSO alone cannot authorize it.
        expect(
          (await h.call('/auth/passkey/generate-register-options', { cookies: entry.cookies }))
            .body,
        ).toMatchObject({ code: 'FRESH_SESSION_REQUIRED' });
        const rows = await h.auth.db
          .select({ factorVerified: schema.authSession.factorVerified })
          .from(schema.authSession)
          .where(eq(schema.authSession.userId, entry.userId));
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.factorVerified === false)).toBe(true);
      }
    }
    const affected = entries.find((entry) => entry.role === 'member');
    if (!affected) throw new Error('missing member fixture');
    const original = ssoPolicy.ssoRequirement;
    const probe = vi.spyOn(ssoPolicy, 'ssoRequirement').mockImplementationOnce(async (...args) => {
      const requirement = await original(...args);
      await h.auth.db
        .update(schema.authSsoProvider)
        .set({ requireSso: true })
        .where(eq(schema.authSsoProvider.providerId, 'passkey-sso'));
      return requirement;
    });
    try {
      const raced = await authenticate(affected.key);
      expect(raced.result.location).toContain('error=SSO_REQUIRED');
      expect(await session(jar(raced.cookies, raced.result.cookies))).toBeNull();
      expect(
        await h.auth.db
          .select()
          .from(schema.authSession)
          .where(
            and(
              eq(schema.authSession.userId, affected.userId),
              eq(schema.authSession.authMethod, 'passkey'),
            ),
          ),
      ).toEqual([]);
    } finally {
      probe.mockRestore();
    }
  });
});
