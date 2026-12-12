import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveSession } from '../src/session.js';
import { resetUserTwoFactor } from '../src/two-factor-reset.js';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';
import { emailSignIn, enroll, totp } from './two-factor-helpers.js';

describe.skipIf(databaseUrl() === null)('Datum two-factor sign-in', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ demo: true });
  });
  afterAll(async () => {
    await h?.close();
  });
  const session = (cookies: string[]) =>
    resolveSession(h.auth, new Headers({ cookie: cookies.join('; ') }));

  it('removes the magic-link session until a correct code, preserves method and sole workspace, encrypts factors', async () => {
    const email = 'factor@example.test';
    let cookies = jar([], (await emailSignIn(h, email)).cookies);
    const workspace = await h.workspace('Two factor');
    const userId = await h.joinWorkspace(email, workspace);
    const factor = await enroll(h, cookies);
    cookies = factor.cookies;
    const [stored] = await h.auth.db
      .select()
      .from(schema.authTwoFactor)
      .where(eq(schema.authTwoFactor.userId, userId));
    expect(stored?.secret).not.toContain(new URL(factor.totpURI).searchParams.get('secret'));
    expect(stored?.backupCodes).not.toContain(factor.backupCodes[0]);
    const challenge = await emailSignIn(h, email);
    expect(challenge.location).toBe('/two-factor?callbackURL=%2Fsettings%3Fsection%3Dsecurity');
    const pending = jar([], challenge.cookies);
    expect(pending.some((cookie) => cookie.includes('session_token='))).toBe(false);
    expect(await session(pending)).toBeNull();
    expect((await h.call('/auth/get-session', { cookies: pending })).body).toBeNull();
    const wrong = await h.call('/auth/two-factor/verify-totp', {
      cookies: pending,
      body: { code: 'invalid' },
    });
    expect(wrong.status).toBe(401);
    expect(await session(pending)).toBeNull();
    const correct = await h.call('/auth/two-factor/verify-totp', {
      cookies: pending,
      body: { code: totp(factor.totpURI) },
    });
    expect(correct.status, JSON.stringify(correct.body)).toBe(200);
    expect(await session(jar(pending, correct.cookies))).toMatchObject({
      workspaceId: workspace,
      authMethod: 'magic_link',
      twoFactorEnabled: true,
      factorVerified: true,
    });
    expect(
      (
        await h.call('/auth/two-factor/verify-totp', {
          cookies: pending,
          body: { code: totp(factor.totpURI) },
        })
      ).status,
    ).toBe(401);
  });

  it('spends backup codes once, rotates trust for this user only, and expires trust after 30 days', async () => {
    const email = 'backup@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const challenge = jar([], (await emailSignIn(h, email)).cookies);
    const verified = await h.call('/auth/two-factor/verify-backup-code', {
      cookies: challenge,
      body: { code: factor.backupCodes[0], trustDevice: true },
    });
    expect(verified.status).toBe(200);
    const trusted = jar([], verified.cookies).filter((c) => c.includes('trust_device='));
    expect(trusted).toHaveLength(1);
    const skip = await emailSignIn(h, email, trusted);
    expect(skip.location).not.toContain('/two-factor');
    expect(await session(jar(trusted, skip.cookies))).toMatchObject({ factorVerified: true });
    const rotated = jar(trusted, skip.cookies).filter((c) => c.includes('trust_device='));
    expect(rotated).not.toEqual(trusted);
    expect((await emailSignIn(h, email, trusted)).location).toContain('/two-factor');
    const other = 'other-factor@example.test';
    await enroll(h, jar([], (await emailSignIn(h, other)).cookies));
    expect((await emailSignIn(h, other, rotated)).location).toContain('/two-factor');
    const identifier =
      decodeURIComponent(rotated[0]?.split('=')[1] ?? '')
        .split('!')[1]
        ?.split('.')[0] ?? '';
    const [trust] = await h.auth.db
      .select()
      .from(schema.authVerification)
      .where(eq(schema.authVerification.identifier, identifier));
    expect(trust?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    await h.auth.db
      .update(schema.authVerification)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.authVerification.identifier, identifier));
    expect((await emailSignIn(h, email, rotated)).location).toContain('/two-factor');
    const pending = jar([], (await emailSignIn(h, email)).cookies);
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: pending,
          body: { code: factor.backupCodes[0] },
        })
      ).status,
    ).toBe(401);
  });

  it('disabling a factor revokes other sessions and trust before re-enrollment', async () => {
    const email = 'disable-and-reenroll@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const challenge = jar([], (await emailSignIn(h, email)).cookies);
    const verified = await h.call('/auth/two-factor/verify-backup-code', {
      cookies: challenge,
      body: { code: factor.backupCodes[0], trustDevice: true },
    });
    const otherBrowser = jar(challenge, verified.cookies);
    expect(await session(otherBrowser)).toMatchObject({ factorVerified: true });
    const disabled = await h.call('/auth/two-factor/disable', {
      cookies: factor.cookies,
      body: {},
    });
    expect(disabled.status).toBe(200);
    const current = jar(factor.cookies, disabled.cookies);
    expect(await session(current)).toMatchObject({
      twoFactorEnabled: false,
      factorVerified: false,
    });
    expect(await session(otherBrowser)).toBeNull();
    await enroll(h, current);
    expect((await emailSignIn(h, email, otherBrowser)).location).toContain('/two-factor?');
  });

  it('limits a challenge to five failures across factors, even without the client rate limiter', async () => {
    const email = 'attempts@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const pending = jar([], (await emailSignIn(h, email)).cookies);
    for (let i = 0; i < 5; i++)
      expect(
        (
          await h.call('/auth/two-factor/verify-totp', {
            cookies: pending,
            body: { code: 'invalid' },
          })
        ).status,
      ).toBe(401);
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: pending,
          body: { code: factor.backupCodes[0] },
        })
      ).status,
    ).toBe(400);
    expect(await session(pending)).toBeNull();
  });

  it('expires a challenge after ten minutes and replaces backup codes on regeneration', async () => {
    const email = 'expiration@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const fresh = await h.call('/auth/two-factor/generate-backup-codes', {
      cookies: factor.cookies,
      body: {},
    });
    expect(fresh.status).toBe(200);
    const codes = (fresh.body as { backupCodes: string[] }).backupCodes;
    expect(codes).toHaveLength(10);
    expect(codes).not.toEqual(factor.backupCodes);
    const pending = jar([], (await emailSignIn(h, email)).cookies);
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: pending,
          body: { code: factor.backupCodes[0] },
        })
      ).status,
    ).toBe(401);
    const challengeCookie = pending.find((cookie) => cookie.includes('ocmgr.two_factor='));
    const identifier = decodeURIComponent(challengeCookie?.split('=')[1] ?? '').split('.')[0] ?? '';
    const [challenge] = await h.auth.db
      .select()
      .from(schema.authVerification)
      .where(eq(schema.authVerification.identifier, identifier));
    expect(challenge?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 590_000);
    expect(challenge?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 600_000);
    await h.auth.db
      .update(schema.authVerification)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.authVerification.identifier, identifier));
    expect(
      (
        await h.call('/auth/two-factor/verify-backup-code', {
          cookies: pending,
          body: { code: codes[0] },
        })
      ).status,
    ).toBe(401);
    expect(await session(pending)).toBeNull();
  });

  it('guards the raw routes and requires a fresh session for every secret read or mutation', async () => {
    const factor = await enroll(h, jar([], (await emailSignIn(h, 'fresh@example.test')).cookies));
    const human = await session(factor.cookies);
    await h.auth.db
      .update(schema.authSession)
      .set({ createdAt: new Date(Date.now() - 601_000) })
      .where(eq(schema.authSession.id, human?.sessionId ?? ''));
    for (const path of [
      'enable',
      'disable',
      'get-totp-uri',
      'generate-backup-codes',
      'view-backup-codes',
    ]) {
      const result = await h.call(`/auth/two-factor/${path}`, {
        cookies: factor.cookies,
        body: { userId: 'somebody-else' },
      });
      expect(result.status, path).toBe(403);
      expect(result.body).toMatchObject({ code: 'FRESH_SESSION_REQUIRED' });
    }
    expect((await h.call('/auth/two-factor/status', { cookies: factor.cookies })).body).toEqual({
      enabled: true,
      totpEnabled: true,
      passkeys: 0,
      passkeysAllowed: true,
      backupCodesRemaining: 10,
    });
    for (const path of ['send-otp', 'verify-otp'])
      expect(
        (
          await h.call(`/auth/two-factor/${path}`, {
            cookies: factor.cookies,
            body: { code: '123456' },
          })
        ).status,
      ).toBe(403);
    expect(
      (
        await h.call('/auth/two-factor/enable', {
          cookies: factor.cookies,
          body: { method: 'otp' },
        })
      ).status,
    ).toBe(403);
    const fresh = jar([], (await emailSignIn(h, 'view-own@example.test')).cookies);
    const own = await enroll(h, fresh);
    const uri = await h.call('/auth/two-factor/get-totp-uri', { cookies: own.cookies, body: {} });
    expect(new URL((uri.body as { totpURI: string }).totpURI).searchParams.get('issuer')).toBe(
      'Datum',
    );
    const viewed = await h.call('/auth/two-factor/view-backup-codes', {
      cookies: own.cookies,
      body: { userId: human?.userId },
    });
    expect((viewed.body as { backupCodes: string[] }).backupCodes).toEqual(own.backupCodes);
    expect(
      (await h.call('/auth/two-factor/view-backup-codes', { body: { userId: human?.userId } }))
        .status,
    ).toBe(401);
  });

  it('carries demo intent through the second session even with multiple memberships', async () => {
    const email = 'demo-factor@example.test';
    const first = jar([], (await emailSignIn(h, email)).cookies);
    await h.joinWorkspace(email, await h.workspace('Other demo membership'));
    const factor = await enroll(h, first);
    const pending = jar([], (await emailSignIn(h, email, [], true)).cookies);
    const verified = await h.call('/auth/two-factor/verify-totp', {
      cookies: pending,
      body: { code: totp(factor.totpURI) },
    });
    expect(await session(jar(pending, verified.cookies))).toMatchObject({
      workspaceId: h.auth.demoWorkspaceId,
      role: 'viewer',
      authMethod: 'magic_link',
    });
  });

  it('owner recovery revokes sessions, factors, trusted browsers and pending challenges', async () => {
    const workspaceId = await h.workspace('Recovery');
    const ownerCookies = jar([], (await emailSignIn(h, 'recovery-owner@example.test')).cookies);
    const ownerId = await h.joinWorkspace('recovery-owner@example.test', workspaceId);
    const email = 'recover@example.test';
    const factor = await enroll(h, jar([], (await emailSignIn(h, email)).cookies));
    const userId = await h.joinWorkspace(email, workspaceId, 'member');
    const pending = jar([], (await emailSignIn(h, email)).cookies);
    await expect(
      resetUserTwoFactor(h.t.db, { workspaceId, ownerId: userId, userId: ownerId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await resetUserTwoFactor(h.t.db, { workspaceId, ownerId, userId });
    expect(await session(factor.cookies)).toBeNull();
    expect(
      (
        await h.call('/auth/two-factor/verify-totp', {
          cookies: pending,
          body: { code: totp(factor.totpURI) },
        })
      ).status,
    ).toBe(401);
    expect(await session(ownerCookies)).not.toBeNull();
    expect((await emailSignIn(h, email)).location).not.toContain('/two-factor');
  });
});
