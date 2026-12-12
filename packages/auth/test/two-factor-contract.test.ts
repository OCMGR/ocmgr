import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  datumTwoFactor,
  isDatumSignIn,
  safeSignInCallback,
  TWO_FACTOR_COOKIE,
} from '../src/two-factor.js';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('better-auth/plugins/two-factor'));
const source = (name: string) => readFileSync(join(root, name), 'utf8');

it('pins the upstream protocol read by our companion metadata and reset, including atomic budgets', () => {
  expect(source('constant.mjs')).toContain(`TWO_FACTOR_COOKIE_NAME = "${TWO_FACTOR_COOKIE}"`);
  expect(source('constant.mjs')).toContain('TRUST_DEVICE_COOKIE_NAME = "trust_device"');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: pins upstream source, not an interpolated string.
  expect(source('index.mjs')).toContain('const identifier = `2fa-${generateRandomString(20)}`');
  // biome-ignore lint/suspicious/noTemplateCurlyInString: pins upstream source, not an interpolated string.
  expect(source('index.mjs')).toContain('identifier: `2fa-attempts-${identifier}`');
  expect(source('index.mjs')).toContain('value: data.user.id');
  expect(source('index.mjs')).toContain('ctx.context.setNewSession(null)');
  expect(source('verify-two-factor.mjs')).toContain(
    'consumeVerificationValue(signedTwoFactorCookie)',
  );
  expect(source('backup-codes/index.mjs')).toContain(
    'field: "backupCodes",\n\t\t\t\t\t\tvalue: twoFactor.backupCodes',
  );
  expect(source('totp/index.mjs')).toContain('beginAttempt(5)');
});
it('extends only Datum magic-link and social callbacks and bounds return destinations', () => {
  for (const path of ['/magic-link/verify', '/callback/github', '/callback/slack'])
    expect(isDatumSignIn(path)).toBe(true);
  for (const path of ['/sso/callback/okta', '/get-session', '/two-factor/verify-totp'])
    expect(isDatumSignIn(path)).toBe(false);
  expect(safeSignInCallback('https://ocmgr.test/consent?a=1', 'https://ocmgr.test')).toBe(
    '/consent?a=1',
  );
  for (const value of [
    'https://evil.test/',
    '//evil.test',
    'https://ocmgr.test//evil.test',
    'javascript:alert(1)',
  ])
    expect(safeSignInCallback(value, 'https://ocmgr.test')).toBe('/');
});

describe('the real plugin hook without a database', () => {
  it.each(['/magic-link/verify', '/callback/github'])(
    'removes the session and carries every expiry cookie on %s',
    async (path) => {
      const createAuthCookie = (name: string, attributes = {}) => ({
        name: `ocmgr.${name}`,
        attributes: { path: '/', httpOnly: true, ...attributes },
      });
      const writes: { identifier: string; value: string; expiresAt: Date }[] = [];
      const context = {
        secret: 'test-only-two-factor-secret-at-least-32-characters',
        options: {},
        oauthConfig: {},
        createAuthCookie,
        authCookies: {
          sessionToken: createAuthCookie('session_token'),
          sessionData: createAuthCookie('session_data'),
        },
        newSession: {
          user: { id: 'person', twoFactorEnabled: true },
          session: { token: 'first-token', activeOrganizationId: 'workspace' },
        } as object | null,
        setNewSession(value: object | null) {
          this.newSession = value;
        },
        responseHeaders: new Headers({ location: 'https://ocmgr.test/consent?client_id=x' }),
        internalAdapter: {
          deleteSession: vi.fn(),
          createVerificationValue: async (row: (typeof writes)[number]) => {
            writes.push(row);
            return row;
          },
        },
        adapter: { findOne: async () => ({ verified: true }) },
      };
      const hook = datumTwoFactor('https://ocmgr.test').hooks.after[0];
      expect(hook).toBeDefined();
      let failure: unknown;
      try {
        await hook?.handler({
          path,
          context,
          headers: new Headers(),
          returnHeaders: true,
        } as never);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ status: 'FOUND' });
      const headers = (failure as { headers: Headers }).headers;
      expect(headers.get('location')).toBe('/two-factor?callbackURL=%2Fconsent%3Fclient_id%3Dx');
      const cookies = headers.getSetCookie();
      expect(
        cookies.some((v) => v.startsWith('ocmgr.session_token=') && v.includes('Max-Age=0')),
      ).toBe(true);
      expect(
        cookies.some((v) => v.startsWith('ocmgr.session_data=') && v.includes('Max-Age=0')),
      ).toBe(true);
      expect(
        cookies.some((v) => v.startsWith('ocmgr.two_factor=') && v.includes('Max-Age=600')),
      ).toBe(true);
      expect(context.newSession).toBeNull();
      expect(context.internalAdapter.deleteSession).toHaveBeenCalledWith('first-token');
      expect(writes).toHaveLength(3);
      expect(writes[0]).toMatchObject({ value: 'person' });
      expect(writes[1]).toMatchObject({
        identifier: `2fa-attempts-${writes[0]?.identifier}`,
        value: '0',
      });
      expect(writes[2]?.identifier).toBe(`datum-2fa:${writes[0]?.identifier}`);
      expect(JSON.parse(writes[2]?.value ?? '{}')).toEqual({
        userId: 'person',
        activeOrganizationId: 'workspace',
        authMethod: path === '/magic-link/verify' ? 'magic_link' : 'social',
      });
    },
  );
});
