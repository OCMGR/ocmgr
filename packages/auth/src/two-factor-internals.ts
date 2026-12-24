/** Better Auth 1.7.31's challenge completion is private. Resolve from its public
 * entry point, never an incidental pnpm path; contract tests pin this boundary. */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GenericEndpointContext } from '@better-auth/core';
import type { User } from 'better-auth';

export interface FactorRecord {
  id: string;
  userId: string;
  secret: string;
  backupCodes: string;
  verified: boolean | null;
  failedVerificationCount: number | null;
  lockedUntil: Date | null;
}
interface Internals {
  verifyTwoFactor(ctx: GenericEndpointContext): Promise<{
    session: { user: User; session: unknown | null };
    key: string;
    valid(ctx: GenericEndpointContext): Promise<unknown>;
    beginAttempt(max: number): Promise<{
      recordFailure(): Promise<unknown>;
      restore(): Promise<unknown>;
    }>;
  }>;
  assertTwoFactorNotLocked(
    ctx: GenericEndpointContext,
    model: string,
    row: FactorRecord,
  ): Promise<void>;
  recordTwoFactorFailure(
    ctx: GenericEndpointContext,
    model: string,
    row: FactorRecord,
  ): Promise<void>;
  resetTwoFactorFailures(
    ctx: GenericEndpointContext,
    model: string,
    row: FactorRecord,
  ): Promise<void>;
}
const root = dirname(createRequire(import.meta.url).resolve('better-auth/plugins/two-factor'));
export const factorInternals: Promise<Internals> = import(
  pathToFileURL(join(root, 'verify-two-factor.mjs')).href
);
