import type { GenericEndpointContext } from '@better-auth/core';
import { runWithAdapter } from '@better-auth/core/context';
import { schema } from '@ocmgr/db';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from 'better-auth/api';
import { symmetricDecrypt } from 'better-auth/crypto';
import { twoFactor } from 'better-auth/plugins';
import { eq } from 'drizzle-orm';
import { syncFactorEnabled } from './factor-lifecycle.js';
import { factorChallengeUser } from './passkeys.js';
import { type AuthDb, authSchema } from './schema.js';
import { ssoRequirement } from './sso.js';
import type { FactorRecord } from './two-factor-internals.js';
import { revokeFactorSessions } from './two-factor-reset.js';

export const TWO_FACTOR_COOKIE = 'two_factor';
export const TWO_FACTOR_FRESH_MS = 10 * 60 * 1000;
export const TWO_FACTOR_SESSION_FIELDS = {
  ssoWorkspaceId: { type: 'string', required: false, input: false },
  factorVerified: { type: 'boolean', required: false, input: false, defaultValue: false },
  authMethod: { type: 'string', required: false, input: false },
} as const;

export function isDatumSignIn(path: string | undefined) {
  return path === '/magic-link/verify' || /^\/callback\/[^/]+$/.test(path ?? '');
}
export function safeSignInCallback(value: string | null | undefined, publicUrl: string) {
  const url = URL.parse(value ?? '/', publicUrl);
  return url?.origin === new URL(publicUrl).origin && !url.pathname.startsWith('//')
    ? `${url.pathname}${url.search}${url.hash}`
    : '/';
}

/** Reuse the plugin's complete challenge/trust implementation, including atomic
 * attempt budgets. Only its path matcher and GET response are extended. */
export function datumTwoFactor(publicUrl: string, db?: AuthDb) {
  const plugin = twoFactor({
    issuer: 'Datum',
    allowPasswordless: true,
    twoFactorCookieMaxAge: 600,
    trustDeviceMaxAge: 30 * 24 * 60 * 60,
    backupCodeOptions: { storeBackupCodes: 'encrypted', amount: 10 },
  });
  const original = plugin.hooks.after[0];
  if (!original) throw new Error('Better Auth two-factor hook missing');
  plugin.hooks.after[0] = {
    matcher: (ctx) => original.matcher(ctx) || isDatumSignIn(ctx.path),
    handler: createAuthMiddleware(async (ctx) => {
      const created = ctx.context.newSession;
      const callback = safeSignInCallback(ctx.context.responseHeaders?.get('location'), publicUrl);
      // better-call's Middleware type omits its runtime returnHeaders envelope.
      const result = (await original.handler({ ...ctx, returnHeaders: true } as Parameters<
        typeof original.handler
      >[0])) as unknown as {
        headers?: Headers;
        response?: { twoFactorRedirect: boolean; twoFactorMethods: string[] };
      };
      for (const [key, value] of result.headers ?? [])
        if (key !== 'set-cookie') ctx.setHeader(key, value);
      for (const cookie of result.headers?.getSetCookie() ?? [])
        ctx.responseHeaders.append('set-cookie', cookie);
      if (created?.user.twoFactorEnabled && ctx.context.newSession) {
        // The upstream hook kept an enrolled user's session after validating the trusted browser.
        await ctx.context.internalAdapter.updateSession(created.session.token, {
          factorVerified: true,
        });
      }
      if (!isDatumSignIn(ctx.path) || !created || ctx.context.newSession) return result.response;
      // The upstream handler has deleted the first session, cleared its cookie,
      // and minted a signed challenge. Bind our metadata to that exact challenge.
      const name = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name;
      const cookie = result.headers?.getSetCookie().find((line) => line.startsWith(`${name}=`));
      const identifier = cookie
        ? decodeURIComponent(cookie.slice(name.length + 1).split(';')[0] ?? '').split('.')[0]
        : undefined;
      if (!identifier?.startsWith('2fa-')) throw new APIError('INTERNAL_SERVER_ERROR');
      await ctx.context.internalAdapter.createVerificationValue({
        identifier: `datum-2fa:${identifier}`,
        value: JSON.stringify({
          userId: created.user.id,
          authMethod: ctx.path === '/magic-link/verify' ? 'magic_link' : 'social',
          activeOrganizationId:
            (created.session as { activeOrganizationId?: string }).activeOrganizationId ?? null,
        }),
        expiresAt: new Date(Date.now() + TWO_FACTOR_FRESH_MS),
      });
      const location = `/two-factor?callbackURL=${encodeURIComponent(callback)}`;
      throw ctx.redirect(location);
    }),
  };
  return {
    ...plugin,
    endpoints: {
      ...plugin.endpoints,
      enableTwoFactor: createAuthEndpoint(
        '/two-factor/enable',
        plugin.endpoints.enableTwoFactor.options,
        async (ctx) => {
          const session = await requireFreshTwoFactorSession(ctx);
          if (!db) throw new APIError('INTERNAL_SERVER_ERROR');
          return db.transaction(async (tx) => {
            const user = await lockFactorSession(tx, session.user.id, session.session.id);
            const [existing] = user.twoFactorEnabled
              ? await tx
                  .select()
                  .from(schema.authTwoFactor)
                  .where(eq(schema.authTwoFactor.userId, user.id))
                  .for('update')
              : [];
            const adapter = drizzleAdapter(tx, { provider: 'pg', schema: authSchema })(
              ctx.context.options,
            );
            const result = await runWithAdapter(adapter, () =>
              plugin.endpoints.enableTwoFactor({
                headers: ctx.headers,
                body: ctx.body,
                context: { ...ctx.context, adapter },
              }),
            );
            // Better Auth issues new recovery codes with each TOTP setup. An
            // enrolled passkey user may already have saved and spent some codes.
            if (!existing || !('backupCodes' in result)) return result;
            const codes = JSON.parse(
              await symmetricDecrypt({
                key: ctx.context.secretConfig,
                data: existing.backupCodes,
              }),
            ) as string[];
            if (!codes.length) return result;
            await tx
              .update(schema.authTwoFactor)
              .set({ backupCodes: existing.backupCodes })
              .where(eq(schema.authTwoFactor.id, existing.id));
            return { ...result, backupCodes: codes };
          });
        },
      ),
      disableTwoFactor: createAuthEndpoint(
        '/two-factor/disable',
        { method: 'POST' },
        async (ctx) => {
          const session = await requireFreshTwoFactorSession(ctx);
          if (!db) throw new APIError('INTERNAL_SERVER_ERROR');
          await db.transaction(async (tx) => {
            await lockFactorSession(tx, session.user.id, session.session.id);
            await tx
              .update(schema.authTwoFactor)
              .set({ secret: '', verified: false })
              .where(eq(schema.authTwoFactor.userId, session.user.id));
            await syncFactorEnabled(tx, session.user.id);
            await revokeFactorSessions(tx, session.user.id, session.session.id);
          });
          return { status: true };
        },
      ),
      datumViewBackupCodes: createAuthEndpoint(
        '/two-factor/view-backup-codes',
        { method: 'POST' },
        async (ctx) => {
          const session = await requireFreshTwoFactorSession(ctx);
          return plugin.endpoints.viewBackupCodes({
            context: ctx.context,
            body: { userId: session.user.id },
          });
        },
      ),
      datumTwoFactorStatus: createAuthEndpoint(
        '/two-factor/status',
        { method: 'GET' },
        async (ctx) => {
          const session = await getSessionFromCtx(ctx);
          const userId = session?.user.id ?? (await factorChallengeUser(ctx)).userId;
          const factor = await ctx.context.adapter.findOne<FactorRecord>({
            model: 'twoFactor',
            where: [{ field: 'userId', value: userId }],
          });
          const passkeys = await ctx.context.adapter.count({
            model: 'passkey',
            where: [{ field: 'userId', value: userId }],
          });
          const totpEnabled = !!factor?.secret && factor.verified === true;
          if (!session) return { passkeys, totpEnabled };
          const passkeysAllowed = db
            ? !(await ssoRequirement(db, session.user.email, session.user.id))
            : false;
          const enabled = session.user.twoFactorEnabled === true;
          const codes = enabled
            ? await plugin.endpoints.viewBackupCodes({
                context: ctx.context,
                body: { userId: session.user.id },
              })
            : null;
          return {
            enabled,
            totpEnabled,
            passkeys,
            passkeysAllowed,
            backupCodesRemaining: codes?.backupCodes.length ?? 0,
          };
        },
      ),
    },
  };
}

/** Plugin consumption happens immediately before createSession. This companion
 * can only be consumed once, by the same user, and is never client supplied. */
export async function twoFactorSessionOrigin(ctx: GenericEndpointContext, userId: string) {
  const name = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name;
  const challenge = await ctx.getSignedCookie(name, ctx.context.secret);
  if (!challenge) throw new APIError('UNAUTHORIZED');
  const row = await ctx.context.internalAdapter.consumeVerificationValue(`datum-2fa:${challenge}`);
  if (!row) throw new APIError('UNAUTHORIZED');
  const origin = JSON.parse(row.value) as {
    userId: string;
    authMethod: 'magic_link' | 'social';
    activeOrganizationId: string | null;
  };
  if (origin.userId !== userId || !['magic_link', 'social'].includes(origin.authMethod))
    throw new APIError('UNAUTHORIZED');
  return origin;
}

function assertFactorFresh(createdAt: Date, needsProof: boolean) {
  if (needsProof || Date.now() - new Date(createdAt).getTime() >= TWO_FACTOR_FRESH_MS)
    throw new APIError('FORBIDDEN', {
      code: 'FRESH_SESSION_REQUIRED',
      message: 'Sign in again to change two-factor',
    });
}

export async function requireFreshTwoFactorSession(ctx: GenericEndpointContext) {
  const session = await getSessionFromCtx(ctx);
  if (!session) throw new APIError('UNAUTHORIZED');
  assertFactorFresh(
    session.session.createdAt,
    !!session.user.twoFactorEnabled && !session.session.factorVerified,
  );
  return session;
}

/** Serialize factor changes with reset and check the committing session's live evidence. */
export async function lockFactorSession(
  tx: Pick<AuthDb, 'select'>,
  userId: string,
  sessionId: string,
) {
  const [user] = await tx
    .select()
    .from(schema.authUser)
    .where(eq(schema.authUser.id, userId))
    .for('update');
  const [session] = await tx
    .select()
    .from(schema.authSession)
    .where(eq(schema.authSession.id, sessionId))
    .for('update');
  if (!user || !session || session.userId !== userId || session.expiresAt <= new Date())
    throw new APIError('UNAUTHORIZED');
  assertFactorFresh(session.createdAt, !!user.twoFactorEnabled && !session.factorVerified);
  return user;
}

/** Fail closed on raw routes, including future plugin factors. */
export async function guardTwoFactor(ctx: GenericEndpointContext) {
  if (!ctx.path?.startsWith('/two-factor/')) return;
  const allowed = [
    'status',
    'view-backup-codes',
    'enable',
    'disable',
    'generate-backup-codes',
    'get-totp-uri',
    'verify-totp',
    'verify-backup-code',
    'passkey/options',
    'passkey/verify',
  ];
  const operation = ctx.path.slice('/two-factor/'.length);
  if (
    !allowed.includes(operation) ||
    (operation === 'enable' && ctx.body?.method && ctx.body.method !== 'totp')
  )
    throw new APIError('FORBIDDEN', { message: 'Use an authenticator app or backup code.' });
  if (operation === 'status' || operation.startsWith('passkey/')) return;
  if (operation === 'verify-totp' || operation === 'get-totp-uri') {
    const session = await getSessionFromCtx(ctx);
    const userId = session?.user.id ?? (await factorChallengeUser(ctx)).userId;
    const factor = await ctx.context.adapter.findOne<FactorRecord>({
      model: 'twoFactor',
      where: [{ field: 'userId', value: userId }],
    });
    if (!factor?.secret)
      throw new APIError('BAD_REQUEST', {
        code: 'TOTP_NOT_ENABLED',
        message: 'No authenticator app is set up.',
      });
    if (session && !factor.verified) await requireFreshTwoFactorSession(ctx);
  }
  if (!operation.startsWith('verify-')) await requireFreshTwoFactorSession(ctx);
  // Completing enrollment is a factor change too. An unauthenticated challenge
  // has its own ten-minute lifetime; it does not need an existing session.
  else {
    const session = await getSessionFromCtx(ctx);
    if (session && !session.user.twoFactorEnabled) await requireFreshTwoFactorSession(ctx);
  }
}
