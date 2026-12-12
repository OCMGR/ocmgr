import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { describe, expect, it } from 'vitest';
import { guardPasskey, PASSKEY_ALGORITHMS, PASSKEY_MAX_AGE } from '../src/passkeys.js';
import { isDatumSignIn } from '../src/two-factor.js';
import { factorInternals } from '../src/two-factor-internals.js';
import { VirtualPasskey } from './passkey-authenticator.js';

it('pins the private completion, budgets, lockout and trust helpers used by the passkey factor', async () => {
  const root = dirname(createRequire(import.meta.url).resolve('better-auth/plugins/two-factor'));
  const source = readFileSync(join(root, 'verify-two-factor.mjs'), 'utf8');
  for (const name of [
    'verifyTwoFactor',
    'assertTwoFactorNotLocked',
    'recordTwoFactorFailure',
    'resetTwoFactorFailures',
  ])
    expect(typeof (await factorInternals)[name as keyof Awaited<typeof factorInternals>]).toBe(
      'function',
    );
  for (const contract of [
    'consumeVerificationValue(signedTwoFactorCookie)',
    'createSession(consumed.value, !!dontRememberMe)',
    'ctx.body.trustDevice',
    'beginAttempt: async (allowedAttempts)',
    'increment: { failedVerificationCount: 1 }',
    'maxFailedAttempts: lockout?.maxFailedAttempts ?? 10',
  ])
    expect(source).toContain(contract);
  expect(isDatumSignIn('/passkey/verify-authentication')).toBe(false);
  expect(PASSKEY_MAX_AGE).toBeLessThanOrEqual(300);
  expect(PASSKEY_ALGORITHMS).toEqual([-7, -257]);
  await expect(guardPasskey({ path: '/passkey/future-method' } as never)).rejects.toMatchObject({
    status: 'FORBIDDEN',
  });
});

describe('real ES256 WebAuthn fixtures', () => {
  it('verifies a registration and signature and refuses bad origin, RP, UV and counter', async () => {
    const authenticator = new VirtualPasskey();
    const options = await generateRegistrationOptions({
      rpName: 'Datum',
      rpID: 'ocmgr.test',
      userName: 'test',
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    });
    const verify = (response: ReturnType<VirtualPasskey['registration']>) =>
      verifyRegistrationResponse({
        response,
        expectedChallenge: options.challenge,
        expectedOrigin: 'https://ocmgr.test',
        expectedRPID: 'ocmgr.test',
        requireUserVerification: true,
        supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
      });
    const good = await verify(authenticator.registration(options));
    expect(good.verified).toBe(true);
    for (const change of [{ origin: 'https://evil.test' }, { rpID: 'evil.test' }, { uv: false }])
      await expect(verify(authenticator.registration(options, change))).rejects.toThrow();
    const credential = good.registrationInfo?.credential;
    expect(credential).toBeDefined();
    if (!credential) throw new Error('Missing fixture credential');
    const auth = (response: ReturnType<VirtualPasskey['assertion']>, counter = 0) =>
      verifyAuthenticationResponse({
        response,
        expectedChallenge: options.challenge,
        expectedOrigin: 'https://ocmgr.test',
        expectedRPID: 'ocmgr.test',
        requireUserVerification: true,
        credential: { ...credential, counter },
      });
    expect((await auth(authenticator.assertion(options))).verified).toBe(true);
    for (const change of [{ origin: 'https://evil.test' }, { rpID: 'evil.test' }, { uv: false }])
      await expect(auth(authenticator.assertion(options, change))).rejects.toThrow();
    await expect(auth(authenticator.assertion(options, { counter: 1 }), 2)).rejects.toThrow();
  });
});
