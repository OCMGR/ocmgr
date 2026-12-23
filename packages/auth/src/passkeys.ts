import { randomUUID } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';
import { defineRequestState } from '@better-auth/core/context';
import { getAuthenticatorName, passkey } from '@better-auth/passkey';
import { schema } from '@ocmgr/db';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { expireCookie, setSessionCookie } from 'better-auth/cookies';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { ensureBackupCodes, syncFactorEnabled } from './factor-lifecycle.js';
import type { AuthDb } from './schema.js';
import { ssoRequirement } from './sso.js';
import {
  lockFactorSession,
  requireFreshTwoFactorSession,
  TWO_FACTOR_COOKIE,
} from './two-factor.js';
import { type FactorRecord, factorInternals } from './two-factor-internals.js';
import { revokeFactorSessions } from './two-factor-reset.js';

export const PASSKEY_OPERATIONS = [
  'generate-register-options',
  'verify-registration',
  'generate-authenticate-options',
  'verify-authentication',
  'list-user-passkeys',
  'delete-passkey',
  'update-passkey',
] as const;
export const PASSKEY_MAX_AGE = 300;
export const PASSKEY_ALGORITHMS = [-7, -257];
const nameSchema = z.string().trim().min(1).max(100);
const idSchema = z.string().min(1).max(2048);
const extensionSchema = z
  .object({ credProps: z.object({ rk: z.boolean().optional() }).optional() })
  .passthrough();
const commonResponse = {
  id: idSchema,
  rawId: idSchema,
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: extensionSchema,
};
const registrationSchema = z.object({
  ...commonResponse,
  response: z.object({
    clientDataJSON: z.string().max(16384),
    attestationObject: z.string().max(65536),
    transports: z
      .array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']))
      .optional(),
  }),
});
const authenticationSchema = z.object({
  ...commonResponse,
  response: z.object({
    clientDataJSON: z.string().max(16384),
    authenticatorData: z.string().max(16384),
    signature: z.string().max(16384),
    userHandle: z.string().max(1024).optional(),
  }),
});
const challengeSchema = z.object({
  challenge: z.string(),
  userId: z.string().optional(),
  sessionId: z.string().optional(),
  factorKey: z.string().optional(),
});
type Ceremony = 'register' | 'authenticate' | 'factor';
const failure = () =>
  new APIError('BAD_REQUEST', {
    code: 'PASSKEY_FAILED',
    message: "That passkey didn't work. Try again or use a code.",
  });

export async function guardPasskey(ctx: GenericEndpointContext) {
  if (!ctx.path?.startsWith('/passkey/')) return;
  const operation = ctx.path.slice('/passkey/'.length);
  if (!(PASSKEY_OPERATIONS as readonly string[]).includes(operation))
    throw new APIError('FORBIDDEN');
}

/** Status and factor options require the actual signed, unexpired challenge. */
export async function factorChallengeUser(ctx: GenericEndpointContext) {
  const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE);
  const key = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof key !== 'string' || !key.startsWith('2fa-')) throw new APIError('UNAUTHORIZED');
  const row = await ctx.context.internalAdapter.findVerificationValue(key);
  if (!row || row.expiresAt <= new Date()) throw new APIError('UNAUTHORIZED');
  return { userId: row.value, key };
}

async function saveChallenge(
  ctx: GenericEndpointContext,
  kind: Ceremony,
  data: z.infer<typeof challengeSchema>,
) {
  const cookie = ctx.context.createAuthCookie(`passkey_${kind}`, { maxAge: PASSKEY_MAX_AGE });
  const identifier = `passkey-${kind}:${randomUUID()}`;
  await ctx.context.internalAdapter.createVerificationValue({
    identifier,
    value: JSON.stringify(data),
    expiresAt: new Date(Date.now() + PASSKEY_MAX_AGE * 1000),
  });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
}
async function consumeChallenge(ctx: GenericEndpointContext, kind: Ceremony) {
  const cookie = ctx.context.createAuthCookie(`passkey_${kind}`);
  const key = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (typeof key !== 'string' || !key.startsWith(`passkey-${kind}:`)) throw failure();
  expireCookie(ctx, cookie);
  const row = await ctx.context.internalAdapter.consumeVerificationValue(key);
  if (!row || row.expiresAt <= new Date()) throw failure();
  return challengeSchema.parse(JSON.parse(row.value));
}

// Bind session/trusted-device issuance to the database row that verified this request.
const assertedPasskey = defineRequestState<string | null>(() => null);
export async function assertedPasskeyExists(tx: Pick<AuthDb, 'select'>, userId: string) {
  const id = await assertedPasskey.get();
  if (!id) return false;
  const [row] = await tx
    .select({ id: schema.authPasskey.id })
    .from(schema.authPasskey)
    .where(and(eq(schema.authPasskey.id, id), eq(schema.authPasskey.userId, userId)))
    .for('key share');
  return !!row;
}

export function datumPasskeys(db: AuthDb, publicUrl: string) {
  const origin = new URL(publicUrl).origin;
  const rpID = new URL(publicUrl).hostname;
  const plugin = passkey({
    rpID,
    rpName: 'Datum',
    origin,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const list = (userId: string) =>
    db.select().from(schema.authPasskey).where(eq(schema.authPasskey.userId, userId));
  const display = (row: typeof schema.authPasskey.$inferSelect) => ({
    id: row.id,
    name: row.name || getAuthenticatorName(row.aaguid) || 'Passkey',
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    deviceType: row.deviceType,
    backedUp: row.backedUp,
  });
  async function registrationSession(ctx: GenericEndpointContext) {
    const session = await getSessionFromCtx(ctx);
    if (!session) throw new APIError('UNAUTHORIZED');
    if (await ssoRequirement(db, session.user.email, session.user.id))
      throw new APIError('FORBIDDEN', {
        code: 'SSO_REQUIRED',
        message: 'Your workspace requires SSO.',
      });
    return requireFreshTwoFactorSession(ctx);
  }
  async function assertion(
    ctx: GenericEndpointContext,
    response: AuthenticationResponseJSON,
    kind: 'authenticate' | 'factor',
    userId?: string,
    factorKey?: string,
  ) {
    const challenge = await consumeChallenge(ctx, kind);
    if (kind === 'factor' && (challenge.userId !== userId || challenge.factorKey !== factorKey))
      throw failure();
    // Ownership is part of the lookup, before the assertion can be trusted.
    const [credential] = await db
      .select()
      .from(schema.authPasskey)
      .where(
        and(
          eq(schema.authPasskey.credentialID, response.id),
          userId ? eq(schema.authPasskey.userId, userId) : undefined,
        ),
      );
    if (!credential) throw failure();
    if (
      response.response.userHandle !== undefined &&
      response.response.userHandle !== Buffer.from(credential.userId).toString('base64url')
    )
      throw failure();
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: true,
        credential: {
          id: credential.credentialID,
          publicKey: Buffer.from(credential.publicKey, 'base64url'),
          counter: credential.counter,
        },
      });
    } catch (error) {
      // Upstream error text can contain counters. Never forward assertion material.
      if (error instanceof Error && error.message.startsWith('Response counter value'))
        ctx.context.logger.warn('Passkey counter rollback refused');
      throw failure();
    }
    if (!verification.verified) throw failure();
    const updated = await db
      .update(schema.authPasskey)
      .set({
        counter: verification.authenticationInfo.newCounter,
        backedUp: verification.authenticationInfo.credentialBackedUp,
        lastUsedAt: new Date(),
      })
      .where(
        and(
          eq(schema.authPasskey.id, credential.id),
          eq(schema.authPasskey.counter, credential.counter),
        ),
      )
      .returning({ id: schema.authPasskey.id });
    if (!updated.length) throw failure();
    await assertedPasskey.set(credential.id);
    return credential.userId;
  }
  return {
    ...plugin,
    // Replace the ceremonies. Upstream 1.7.31 can require user verification and
    // restrict algorithms, but it does not refuse people whose workspace requires
    // SSO, count a passkey as a second factor or compare the counter as it updates
    // it. Keep its model and metadata, never its routes.
    endpoints: {
      generatePasskeyRegistrationOptions: createAuthEndpoint(
        '/passkey/generate-register-options',
        { method: 'GET' },
        async (ctx) => {
          const session = await registrationSession(ctx);
          const options = await generateRegistrationOptions({
            rpID,
            rpName: 'Datum',
            userName: session.user.email,
            userID: Buffer.from(session.user.id),
            attestationType: 'none',
            supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
            authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
            excludeCredentials: (await list(session.user.id)).map((row) => ({
              id: row.credentialID,
            })),
          });
          await saveChallenge(ctx, 'register', {
            challenge: options.challenge,
            userId: session.user.id,
            sessionId: session.session.id,
          });
          return options;
        },
      ),
      verifyPasskeyRegistration: createAuthEndpoint(
        '/passkey/verify-registration',
        {
          method: 'POST',
          body: z.object({ response: registrationSchema, name: nameSchema.optional() }),
        },
        async (ctx) => {
          const session = await registrationSession(ctx);
          const challenge = await consumeChallenge(ctx, 'register');
          if (challenge.userId !== session.user.id || challenge.sessionId !== session.session.id)
            throw failure();
          let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
          try {
            verification = await verifyRegistrationResponse({
              response: ctx.body.response as RegistrationResponseJSON,
              expectedChallenge: challenge.challenge,
              expectedOrigin: origin,
              expectedRPID: rpID,
              requireUserVerification: true,
              supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
            });
          } catch {
            throw failure();
          }
          const info = verification.registrationInfo;
          if (
            !verification.verified ||
            !info ||
            // residentKey 'required' already makes the authenticator create a
            // discoverable credential or fail the ceremony. Password managers
            // (1Password, Bitwarden) and some browser/key pairs omit credProps,
            // so only an explicit rk: false is refused.
            ctx.body.response.clientExtensionResults.credProps?.rk === false
          )
            throw failure();
          return db.transaction(async (tx) => {
            const user = await lockFactorSession(tx, session.user.id, session.session.id);
            if (await ssoRequirement(tx, user.email, user.id))
              throw new APIError('FORBIDDEN', { code: 'SSO_REQUIRED' });
            const [row] = await tx
              .insert(schema.authPasskey)
              .values({
                id: randomUUID(),
                userId: session.user.id,
                name: ctx.body.name ?? null,
                credentialID: info.credential.id,
                publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
                counter: info.credential.counter,
                deviceType: info.credentialDeviceType,
                backedUp: info.credentialBackedUp,
                aaguid: info.aaguid,
                transports: ctx.body.response.response.transports?.join(',') ?? null,
              })
              .onConflictDoNothing()
              .returning();
            if (!row) throw failure();
            const backupCodes = await ensureBackupCodes(tx, ctx, session.user.id);
            await syncFactorEnabled(tx, session.user.id);
            await tx
              .update(schema.authSession)
              .set({ factorVerified: true })
              .where(eq(schema.authSession.id, session.session.id));
            return { passkey: display(row), ...(backupCodes ? { backupCodes } : {}) };
          });
        },
      ),
      generatePasskeyAuthenticationOptions: createAuthEndpoint(
        '/passkey/generate-authenticate-options',
        { method: 'GET' },
        async (ctx) => {
          const options = await generateAuthenticationOptions({
            rpID,
            userVerification: 'required',
          });
          await saveChallenge(ctx, 'authenticate', { challenge: options.challenge });
          return options;
        },
      ),
      verifyPasskeyAuthentication: createAuthEndpoint(
        '/passkey/verify-authentication',
        {
          method: 'POST',
          body: z.object({ response: authenticationSchema }),
        },
        async (ctx) => {
          const userId = await assertion(
            ctx,
            ctx.body.response as AuthenticationResponseJSON,
            'authenticate',
          );
          const user = await ctx.context.internalAdapter.findUserById(userId);
          if (!user) throw failure();
          const session = await ctx.context.internalAdapter.createSession(userId);
          if (!session) throw new APIError('UNAUTHORIZED');
          await setSessionCookie(ctx, { session, user });
          return { success: true };
        },
      ),
      listPasskeys: createAuthEndpoint(
        '/passkey/list-user-passkeys',
        { method: 'GET' },
        async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          if (!session) throw new APIError('UNAUTHORIZED');
          return (await list(session.user.id)).map(display);
        },
      ),
      updatePasskey: createAuthEndpoint(
        '/passkey/update-passkey',
        {
          method: 'POST',
          body: z.object({ id: idSchema, name: nameSchema }),
        },
        async (ctx) => {
          const session = await requireFreshTwoFactorSession(ctx);
          return db.transaction(async (tx) => {
            await lockFactorSession(tx, session.user.id, session.session.id);
            const [row] = await tx
              .update(schema.authPasskey)
              .set({ name: ctx.body.name })
              .where(
                and(
                  eq(schema.authPasskey.id, ctx.body.id),
                  eq(schema.authPasskey.userId, session.user.id),
                ),
              )
              .returning();
            if (!row) throw new APIError('NOT_FOUND');
            return { passkey: display(row) };
          });
        },
      ),
      deletePasskey: createAuthEndpoint(
        '/passkey/delete-passkey',
        {
          method: 'POST',
          body: z.object({ id: idSchema }),
        },
        async (ctx) => {
          const session = await requireFreshTwoFactorSession(ctx);
          await db.transaction(async (tx) => {
            await lockFactorSession(tx, session.user.id, session.session.id);
            const removed = await tx
              .delete(schema.authPasskey)
              .where(
                and(
                  eq(schema.authPasskey.id, ctx.body.id),
                  eq(schema.authPasskey.userId, session.user.id),
                ),
              )
              .returning({ id: schema.authPasskey.id });
            if (!removed.length) throw new APIError('NOT_FOUND');
            await syncFactorEnabled(tx, session.user.id);
            await revokeFactorSessions(tx, session.user.id, session.session.id);
          });
          return { status: true };
        },
      ),
      passkeyFactorOptions: createAuthEndpoint(
        '/two-factor/passkey/options',
        { method: 'POST' },
        async (ctx) => {
          const challenge = await factorChallengeUser(ctx);
          const options = await generateAuthenticationOptions({
            rpID,
            userVerification: 'required',
            allowCredentials: (await list(challenge.userId)).map((row) => ({
              id: row.credentialID,
            })),
          });
          await saveChallenge(ctx, 'factor', {
            challenge: options.challenge,
            userId: challenge.userId,
            factorKey: challenge.key,
          });
          return options;
        },
      ),
      passkeyFactorVerify: createAuthEndpoint(
        '/two-factor/passkey/verify',
        {
          method: 'POST',
          body: z.object({ response: authenticationSchema, trustDevice: z.boolean().optional() }),
        },
        async (ctx) => {
          const challenge = await factorChallengeUser(ctx);
          // These endpoints complete an email/social challenge, never step up an
          // unrelated existing session in the same browser.
          if (await getSessionFromCtx(ctx)) throw new APIError('BAD_REQUEST');
          const helpers = await factorInternals;
          const factor = await helpers.verifyTwoFactor(ctx);
          if (factor.session.user.id !== challenge.userId) throw new APIError('UNAUTHORIZED');
          const row = await ctx.context.adapter.findOne<FactorRecord>({
            model: 'twoFactor',
            where: [{ field: 'userId', value: challenge.userId }],
          });
          if (!row) throw new APIError('UNAUTHORIZED');
          await helpers.assertTwoFactorNotLocked(ctx, 'twoFactor', row);
          const attempt = await factor.beginAttempt(5);
          try {
            await assertion(
              ctx,
              ctx.body.response as AuthenticationResponseJSON,
              'factor',
              challenge.userId,
              challenge.key,
            );
          } catch {
            await attempt.recordFailure();
            await helpers.recordTwoFactorFailure(ctx, 'twoFactor', row);
            throw failure();
          }
          await helpers.resetTwoFactorFailures(ctx, 'twoFactor', row);
          return factor.valid(ctx);
        },
      ),
    },
  };
}
