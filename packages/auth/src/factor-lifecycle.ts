import { randomUUID } from 'node:crypto';
import type { GenericEndpointContext } from '@better-auth/core';
import { schema } from '@ocmgr/db';
import { generateRandomString, symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { eq, sql } from 'drizzle-orm';
import type { AuthDb } from './schema.js';

type FactorDb = Pick<AuthDb, 'select' | 'insert' | 'update' | 'delete'>;

/** Call with the user's row locked in the same transaction as the factor change. */
export async function syncFactorEnabled(db: FactorDb, userId: string) {
  const [user] = await db
    .update(schema.authUser)
    .set({
      twoFactorEnabled: sql`exists (select 1 from auth_passkey where user_id = ${userId})
      or exists (select 1 from auth_two_factor where user_id = ${userId} and verified = true and secret <> '')`,
    })
    .where(eq(schema.authUser.id, userId))
    .returning();
  // With no factor left, recovery codes must stop working too.
  if (!user?.twoFactorEnabled) {
    await db.delete(schema.authTwoFactor).where(eq(schema.authTwoFactor.userId, userId));
    await db
      .update(schema.authSession)
      .set({ factorVerified: false })
      .where(eq(schema.authSession.userId, userId));
  }
  return user;
}

/** Empty secret + verified:false is recovery/lockout storage, not TOTP enrollment. */
export async function ensureBackupCodes(db: FactorDb, ctx: GenericEndpointContext, userId: string) {
  const [row] = await db
    .select()
    .from(schema.authTwoFactor)
    .where(eq(schema.authTwoFactor.userId, userId));
  if (row) {
    const codes = JSON.parse(
      await symmetricDecrypt({ key: ctx.context.secretConfig, data: row.backupCodes }),
    ) as string[];
    const [user] = await db
      .select({ enabled: schema.authUser.twoFactorEnabled })
      .from(schema.authUser)
      .where(eq(schema.authUser.id, userId));
    // An abandoned, unverified TOTP setup has not delivered active recovery codes.
    if (codes.length && user?.enabled) return undefined;
  }
  const backupCodes = Array.from({ length: 10 }, () => {
    const code = generateRandomString(10, 'a-z', '0-9', 'A-Z');
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
  const encrypted = await symmetricEncrypt({
    key: ctx.context.secretConfig,
    data: JSON.stringify(backupCodes),
  });
  if (row)
    await db
      .update(schema.authTwoFactor)
      .set({ backupCodes: encrypted })
      .where(eq(schema.authTwoFactor.id, row.id));
  else
    await db
      .insert(schema.authTwoFactor)
      .values({ id: randomUUID(), userId, secret: '', verified: false, backupCodes: encrypted });
  return backupCodes;
}
