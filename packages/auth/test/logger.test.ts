import { createHmac } from 'node:crypto';
import { createLogger } from '@better-auth/core/env';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createAuth } from '../src/config.js';
import { authLogger, sanitiseAuthMessage } from '../src/logger.js';

describe('authentication diagnostic redaction', () => {
  it('forwards a sanitised first line and drops payloads at every log level', () => {
    const sink = vi.fn();
    const logger = createLogger({ ...authLogger(sink), level: 'debug' });
    for (const level of ['debug', 'info', 'success', 'warn', 'error'] as const) {
      logger[level](
        'Invalid callbackURL: https://x/cb?code=secret-code\nsecret-second-line',
        { token: 'secret-argument' },
        new Error('secret-error'),
      );
    }
    // Better Auth also calls logger.error(error), despite its string signature.
    logger.error(new Error('secret-first-argument') as never);
    expect(sink).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(sink.mock.calls)).not.toContain('secret-');
    expect(sink).toHaveBeenCalledWith('authentication diagnostic', {
      level: 'warn',
      message: 'Invalid callbackURL: https://x/cb',
      error_class: 'Error',
    });
    expect(sink).toHaveBeenLastCalledWith('authentication diagnostic', {
      level: 'error',
      error_class: 'Error',
    });
  });

  /*
   * What an operator needs to find a proxy or origin misconfiguration, with
   * everything credential- or person-shaped taken out.
   */
  it.each([
    ['Invalid callbackURL: https://x/cb?code=s', 'Invalid callbackURL: https://x/cb'],
    ['Provider not found', 'Provider not found'],
    ['Failed to get user info', 'Failed to get user info'],
    ['Invalid origin: https://user:pw@evil.example/#frag', 'Invalid origin: https://evil.example/'],
    [
      'cookie ocmgr.session_token=abc.def; Path=/',
      'cookie ocmgr.session_token=[redacted]; Path=[redacted]',
    ],
    ['Authorization Bearer sk_live_abcdef', 'Authorization Bearer [redacted]'],
    ['User ada@example.com not found', 'User [email] not found'],
    [`token ${'a'.repeat(40)} rejected`, 'token [redacted] rejected'],
    ['Failed query: select * from auth_session where token = $1', undefined],
    ['insert into auth_user (email) values ($1)', undefined],
    ['', undefined],
    ['\nsecond line only', undefined],
  ])('sanitises %j', (message, expected) => {
    expect(sanitiseAuthMessage(message)).toBe(expected);
  });

  /*
   * A URL's origin and path survive whatever their length — they are what
   * the operator compares with the configuration — and so do the words of
   * Better Auth's own messages.
   */
  it.each([
    [
      'Invalid callbackURL: https://app.ocmgr.example/connections/github/callback',
      'Invalid callbackURL: https://app.ocmgr.example/connections/github/callback',
    ],
    [
      'Invalid callbackURL: https://app.ocmgr.example/connections/github/callback?code=abc123&state=xyz',
      'Invalid callbackURL: https://app.ocmgr.example/connections/github/callback',
    ],
    [
      'Invalid redirect URL: https://ocmgr-production.fly.dev/auth/oauth2/callback/slack.',
      'Invalid redirect URL: https://ocmgr-production.fly.dev/auth/oauth2/callback/slack.',
    ],
    [
      'If it is a valid URL, please add https://ocmgr.example:8443 to trustedOrigins in your auth config',
      'If it is a valid URL, please add https://ocmgr.example:8443 to trustedOrigins in your auth config',
    ],
    ['OAuth state mismatch', 'OAuth state mismatch'],
    ['Invalid token', 'Invalid token'],
    ['token expired', 'token expired'],
    [
      'Social provider github is missing clientId or clientSecret',
      'Social provider github is missing clientId or clientSecret',
    ],
    [
      'OAuth proxy payload expired or invalid (age: 700s, maxAge: 600s)',
      'OAuth proxy payload expired or invalid (age: 700s, maxAge: 600s)',
    ],
    // `<key> is <word>` loses only a value-shaped word: these are Better
    // Auth's own messages, and "not" is the part the operator needs.
    ['Email and password is not enabled', 'Email and password is not enabled'],
    ['Password is too short', 'Password is too short'],
    ['Client Secret is required', 'Client Secret is required'],
    ['The session is missing a user', 'The session is missing a user'],
  ])('keeps %j', (message, expected) => {
    expect(sanitiseAuthMessage(message)).toBe(expected);
  });

  /*
   * Short tokens in paths and JSON, codes after known keys, quoted values
   * and names must not survive redaction.
   */
  it.each([
    [
      'Invalid callbackURL: https://ocmgr.example/auth/reset-password/Xk29fQpL7mZ',
      'Invalid callbackURL: https://ocmgr.example/auth/reset-password/[redacted]',
      'Xk29fQpL7mZ',
    ],
    [
      'Redirect to https://ocmgr.example/mcp/0b6f3c1e-2a4d-4e8f-9c7b-5d1a2e3f4a5b denied',
      'Redirect to https://ocmgr.example/mcp/[redacted] denied',
      '0b6f3c1e',
    ],
    [
      'token exchange failed: {"code":"abc123","error":"bad"}',
      'token exchange failed: {"code":"[redacted]","error":"[redacted]"}',
      'abc123',
    ],
    ['provider answered {"otp": 482913}', 'provider answered {"otp":"[redacted]"}', '482913'],
    ['verification code: 482913', 'verification code: [redacted]', '482913'],
    ['otp 482913 rejected', 'otp [redacted] rejected', '482913'],
    ['the code is 482913', 'the code is [redacted]', '482913'],
    ['the password is hunter2', 'the password is [redacted]', 'hunter2'],
    ['token abc123de rejected', 'token [redacted] rejected', 'abc123de'],
    ['session a1b2c3d4e5 not found', 'session [redacted] not found', 'a1b2c3d4e5'],
    [
      'Failed to get user info for name: Ada Lovelace',
      'Failed to get user info for name: [redacted]',
      'Lovelace',
    ],
    ['User "Ada Lovelace" not found', 'User "[redacted]" not found', 'Lovelace'],
    ["Found schema 'ada_private' for user", "Found schema '[redacted]' for user", 'ada_private'],
    [
      'Sign-up attempt for existing email: ada@example.com',
      'Sign-up attempt for existing email: [redacted]',
      'ada@',
    ],
    ['lookup of user 12345678 failed', 'lookup of user [redacted] failed', '12345678'],
    [
      'unexpected id 9f86d081884c7d65 in response',
      'unexpected id [redacted] in response',
      '9f86d081884c7d65',
    ],
    ['signature Zm9vYmFyYmF6cXV4 invalid', 'signature [redacted] invalid', 'Zm9vYmFyYmF6cXV4'],
    // A URL's path is kept, but not an address or a letters-only token in it:
    // Better Auth's magic-link token is 32 letters, a-z and A-Z.
    [
      'Invalid callbackURL: https://ocmgr.example/users/ada@example.com/cb',
      'Invalid callbackURL: https://ocmgr.example/users/[email]/cb',
      'ada@',
    ],
    [
      'Invalid callbackURL: https://ocmgr.example/users/ada%40example.com/cb',
      'Invalid callbackURL: https://ocmgr.example/users/[email]/cb',
      'ada%40',
    ],
    [
      'Invalid callbackURL: https://ocmgr.example/verify/QwErTyUiOpAsDfGhJkLzXcVbNmQwErTy',
      'Invalid callbackURL: https://ocmgr.example/verify/[redacted]',
      'QwErTyUiOp',
    ],
  ])('drops the secret from %j', (message, expected, secret) => {
    const out = sanitiseAuthMessage(message);
    expect(out).toBe(expected);
    expect(out).not.toContain(secret);
  });

  /*
   * Better Auth's actionable literals must survive: a dotted config path of
   * 32 or more characters, a backticked docs URL, prose with "delete … from"
   * or "delete … set" in it, and the provider id a logout failure is about.
   */
  it.each([
    [
      'Ensure your runtime forwards a trusted client IP header, then set `advanced.ipAddress.ipAddressHeaders` or `advanced.ipAddress.trustedProxies`',
      'Ensure your runtime forwards a trusted client IP header, then set `advanced.ipAddress.ipAddressHeaders` or `advanced.ipAddress.trustedProxies`',
    ],
    [
      "Reset password isn't enabled.Please pass an emailAndPassword.sendResetPassword function in your auth config!",
      "Reset password isn't enabled.Please pass an emailAndPassword.sendResetPassword function in your auth config!",
    ],
    [
      '[better-auth] `session.cookieCache.refreshCache` is enabled while `database` or `secondaryStorage` is configured.',
      '[better-auth] `session.cookieCache.refreshCache` is enabled while `database` or `secondaryStorage` is configured.',
    ],
    [
      'Check `https://better-auth.com/docs/authentication/email-password` for more!',
      'Check `https://better-auth.com/docs/authentication/email-password` for more!',
    ],
    ['Failed to delete session from database', 'Failed to delete session from database'],
    [
      'Failed to delete committed user sessions from secondary storage',
      'Failed to delete committed user sessions from secondary storage',
    ],
    [
      '[Dynamic Access Control] The session is missing an active organization id to delete a role. Either set an active org id, or pass an organizationId in the request body.',
      '[Dynamic Access Control] The session is missing an active organization id to delete a role. Either set an active org id, or pass an organizationId in the request body.',
    ],
    [
      '[Dynamic Access Control] The session is missing an active organization id to update a role. Either set an active org id',
      '[Dynamic Access Control] The session is missing an active organization id to update a role. Either set an active org id',
    ],
    [
      'Failed to create logout URL for provider "okta"',
      'Failed to create logout URL for provider "okta"',
    ],
    ['session token expired', 'session token expired'],
    // A person key after a credential key's colon is Better Auth's word, not a value.
    ['Reset Password: User not found', 'Reset Password: User not found'],
    ['invalid code verifier', 'invalid code verifier'],
    ['state cookie missing', 'state cookie missing'],
  ])('keeps %j', (message, expected) => {
    expect(sanitiseAuthMessage(message)).toBe(expected);
  });

  /*
   * The keeping rules above must not let credentials or personal values
   * through, even when they resemble diagnostic text.
   */
  it.each([
    ["provider answered {'code': 'abc'}", "provider answered {'code': '[redacted]'}", "'abc'"],
    [
      "{'state': 'xyzzyq', 'otp': '4821'}",
      "{'state': '[redacted]', 'otp': '[redacted]'}",
      'xyzzyq',
    ],
    [
      "Found tables in schema 'ada_private': x",
      "Found tables in schema '[redacted]': x",
      'ada_private',
    ],
    ['verification failed for 48213', 'verification failed for [redacted]', '48213'],
    ['one-time code 4821 rejected', 'one-time code [redacted] rejected', '4821'],
    ['token abcdef rejected', 'token [redacted] rejected', 'abcdef'],
    ['password: hunter rejected', 'password: [redacted] rejected', 'hunter'],
    ['state xyzzyq mismatch', 'state [redacted] mismatch', 'xyzzyq'],
    ['the state is qwertyu', 'the state is [redacted]', 'qwertyu'],
    // A provider id is kept only as an identifier, never a token or an address.
    [
      'Failed to create logout URL for provider "a1b2c3d4e5f6"',
      'Failed to create logout URL for provider "[redacted]"',
      'a1b2c3d4e5f6',
    ],
    [
      'Failed to create logout URL for provider "ada@example.com"',
      'Failed to create logout URL for provider "[redacted]"',
      'ada@',
    ],
    // A 32+ run that is not camelCase words joined by dots is still a token.
    [
      'cookie value QwErTyUiOpAsDfGhJk.LzXcVbNmQwErTyUiOp rejected',
      'cookie value [redacted] rejected',
      'QwErTy',
    ],
    // A backtick ends the URL; its query still goes.
    ['see `https://x.example/cb?code=s3cret` now', 'see `https://x.example/cb` now', 's3cret'],
    // SQL is still dropped whole, by statement shape.
    ['delete from auth_session where token = $1', undefined, 'auth_session'],
    ['update auth_session set token = $1', undefined, 'auth_session'],
    ['select token from auth_session', undefined, 'auth_session'],
  ])('drops the secret from %j', (message, expected, secret) => {
    const out = sanitiseAuthMessage(message);
    expect(out).toBe(expected);
    expect(out ?? '').not.toContain(secret);
  });

  it('never reads a non-string message', () => {
    expect(sanitiseAuthMessage(new Error('Invalid callbackURL'))).toBeUndefined();
    expect(sanitiseAuthMessage({ message: 'x' })).toBeUndefined();
  });

  it.each([true, false])(
    'keeps signed session credentials out of real handler failures (custom log: %s)',
    async (customLog) => {
      const pool = new pg.Pool();
      let failSession = false;
      let refusedSessionQuery = false;
      const query = async (input: string | { text: string }) => {
        const text = typeof input === 'string' ? input : input.text;
        if (failSession && text.includes('auth_session')) {
          refusedSessionQuery = true;
          throw new Error('synthetic driver failure');
        }
        return { rows: [], fields: [], rowCount: 0, command: 'SELECT' };
      };
      vi.spyOn(pool, 'query').mockImplementation(query as never);
      vi.spyOn(pool, 'connect').mockResolvedValue({ query, release() {} } as never);
      const sink = vi.fn();
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const secret = 'synthetic-security-review-auth-secret-123456789';
      const token = 'synthetic-session-credential-do-not-log';
      const signature = createHmac('sha256', secret).update(token).digest('base64');
      const auth = createAuth({
        pool,
        secret,
        publicUrl: 'https://ocmgr.test',
        createWorkspace: async () => ({ id: 'unused' }),
        ...(customLog ? { log: sink } : {}),
      });
      try {
        await auth.ready;
        failSession = true;
        const response = await auth.handler(
          new Request('https://ocmgr.test/auth/get-session', {
            headers: {
              cookie: `__Secure-ocmgr.session_token=${encodeURIComponent(`${token}.${signature}`)}`,
            },
          }),
        );
        expect(response.status).toBe(500);
        expect(refusedSessionQuery).toBe(true);
        const diagnostics = customLog ? sink.mock.calls : stderr.mock.calls;
        expect(diagnostics.length).toBeGreaterThan(0);
        const output = JSON.stringify([
          sink.mock.calls,
          stderr.mock.calls,
          warnings.mock.calls,
          await response.text(),
        ]);
        expect(output).not.toContain(token);
        expect(output).not.toContain('Failed query:');
        expect(output).not.toContain('synthetic driver failure');
        expect(output).toContain('authentication diagnostic');
        expect(output).toContain('error_class');
      } finally {
        await auth.close();
        await pool.end();
        vi.restoreAllMocks();
      }
    },
  );
});

it('scrubs SSO secret spellings from dependency diagnostics', () => {
  for (const key of [
    'backupCodes',
    'backup_codes',
    'totpURI',
    'totp_uri',
    'clientSecret',
    'client_secret',
    'oidcConfig',
    'oidc_config',
  ]) {
    expect(sanitiseAuthMessage(`${key}: confidential`)).not.toContain('confidential');
  }
});

it.each([
  'publicKey',
  'public_key',
  'challenge',
  'userHandle',
  'credentialID',
  'clientDataJSON',
  'authenticatorData',
  'attestationObject',
  'signature',
])('redacts WebAuthn %s without forwarding ceremony material', (field) => {
  expect(sanitiseAuthMessage(`${field}: sensitivevalue`)).not.toContain('sensitivevalue');
});
