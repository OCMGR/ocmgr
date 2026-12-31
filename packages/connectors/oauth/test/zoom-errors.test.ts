import type { OAuth2Auth } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { OAuthClientError, requestTokens } from '../src/client.js';
import { ZOOM_OAUTH_HINTS } from '../src/zoom-errors.js';

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://zoom.us/oauth/authorize',
  tokenUrl: 'https://zoom.us/oauth/token',
  scopes: ['read'],
  pkce: 'S256',
  tokenAuth: 'basic-pkce-body',
  refresh: 'standard',
};
const marker = 'SECRET-code-verifier-token-https://evil.test/?token=private';
async function rejected(payload: unknown, tokenUrl = auth.tokenUrl, status = 400) {
  try {
    await requestTokens(
      { ...auth, tokenUrl },
      { clientId: 'id', clientSecret: marker },
      { grant_type: 'authorization_code', code: marker, code_verifier: marker },
      { fetch: async () => Response.json(payload, { status }) },
    );
  } catch (error) {
    expect(error).toBeInstanceOf(OAuthClientError);
    // These are the error representations callers can return or log. Provider
    // response data must not be attached even to non-message properties.
    expect(`${error}\n${(error as Error).stack}\n${JSON.stringify(error)}`).not.toContain(marker);
    return error as OAuthClientError;
  }
  throw new Error('Expected rejected token request');
}

describe('safe Zoom OAuth diagnostics', () => {
  it.each([
    [4702, 'client'],
    [4704, 'client'],
    [4705, 'request'],
    [4706, 'request'],
    [4709, 'redirect'],
    [4711, 'scopes'],
    [4717, 'disabled'],
    [4733, 'expired'],
    [4734, 'code'],
    [4735, 'owner'],
    [4737, 'revoked'],
    [4738, 'disabled'],
    [4741, 'revoked'],
  ] as const)(
    'classifies documented code %s without retaining hostile text',
    async (code, hint) => {
      for (const value of [code, String(code)]) {
        const error = await rejected({
          error: 'invalid_grant',
          code: value,
          reason: marker,
          error_description: marker,
          access_token: marker,
          refresh_token: marker,
          url: marker,
        });
        expect(error.reason).toBe('invalid_grant');
        expect(error.zoomHint).toBe(hint);
        expect(error.message).toBe(ZOOM_OAUTH_HINTS[hint]);
        expect(Object.keys(error).sort()).toEqual(['name', 'reason', 'unavailable', 'zoomHint']);
      }
    },
  );

  it.each([
    ['Redirect URI mismatch.', 'redirect'],
    ['Invalid request : Redirect URI mismatch.', 'redirect'],
    ['Invalid authorization code.', 'code'],
    ['Code is expired', 'expired'],
    ['Invalid client secret.', 'client'],
    ['Refresh token invalid.', 'scopes'],
    ['The app has been disabled', 'disabled'],
    ['The token has been revoked.', 'revoked'],
  ] as const)('recognizes only known reason text: %s', async (reason, hint) => {
    const error = await rejected({ error: 'invalid_grant', reason, error_description: marker });
    expect(error.message).toBe(ZOOM_OAUTH_HINTS[hint]);
  });

  it.each([
    { code: 9999, reason: marker },
    { code: `4709${marker}`, reason: `Redirect URI mismatch: ${marker}` },
    { code: { value: 4709 }, reason: ['Redirect URI mismatch.'] },
    { reason: `Invalid authorization code.${marker}` },
    { reason: `Invalid request : Redirect URI mismatch. ${marker}` },
    { reason: `Invalid request : Redirect URI mismatch: ${marker}` },
    { reason: marker.repeat(1000) },
    { error_description: 'Redirect URI mismatch.' },
  ])('keeps unknown or extended provider data generic', async (fields) => {
    const error = await rejected({ error: 'invalid_grant', ...fields });
    expect(error.zoomHint).toBeUndefined();
    expect(error.message).toBe('Reconnect from Settings → Sources.');
  });

  it.each([
    'https://provider.test/token',
    'https://zoom.us.evil.test/oauth/token',
    'https://zoom.us/other',
    'https://zoom.us:8443/oauth/token',
  ])('does not interpret another endpoint as Zoom: %s', async (url) => {
    const error = await rejected({ error: 'invalid_grant', code: 4709, reason: marker }, url);
    expect(error.zoomHint).toBeUndefined();
  });

  it('retains provider classification for client errors and HTTP failures', async () => {
    const error = await rejected({ error: 'invalid_client', code: 4704, reason: marker });
    expect(error.reason).toBe('provider');
    expect(error.message).toBe(ZOOM_OAUTH_HINTS.client);
    const httpError = await rejected({ code: 4709, reason: marker });
    expect(httpError.reason).toBe('provider');
    expect(httpError.message).toBe(ZOOM_OAUTH_HINTS.redirect);
  });

  it('does not classify the prefixed reason from other providers or description fields', async () => {
    const reason = 'Invalid request : Redirect URI mismatch.';
    const other = await rejected({ error: 'invalid_grant', reason }, 'https://provider.test/token');
    const description = await rejected({ error: 'invalid_grant', error_description: reason });
    for (const error of [other, description]) {
      expect(error.zoomHint).toBeUndefined();
      expect(error.message).toBe('Reconnect from Settings → Sources.');
    }
  });

  it('does not turn successful token responses into provider errors', async () => {
    const tokens = await requestTokens(
      auth,
      { clientId: 'id', clientSecret: marker },
      {},
      {
        fetch: async () => Response.json({ access_token: 'valid', code: 4709, reason: marker }),
      },
    );
    expect(tokens.access_token).toBe('valid');
    expect(tokens).not.toHaveProperty('reason');
    expect(tokens).not.toHaveProperty('code');
  });
});
