/** Only static classifications leave this module; provider text can contain credentials. */
export const ZOOM_OAUTH_HINTS = {
  client:
    'Zoom rejected the app credentials. Check that the client ID and secret belong to the same Development or Production app environment.',
  request: 'Zoom rejected the token request parameters. Check the connector OAuth configuration.',
  redirect:
    'Zoom rejected the redirect URI. Check that the app redirect URI exactly matches the callback shown in connection setup.',
  scopes:
    'Zoom rejected the refresh token scopes. Check the app scopes, then reconnect from Settings → Sources.',
  disabled:
    'The Zoom app or its access has been disabled. Ask the Zoom account administrator to check app access.',
  expired:
    'The Zoom authorization code expired. Reconnect from Settings → Sources and complete authorization within five minutes.',
  code: 'Zoom rejected the authorization code. Start a new connection attempt from Settings → Sources; do not reuse a callback link.',
  owner: 'The Zoom token owner no longer exists. Reconnect using an existing Zoom account.',
  revoked:
    'Zoom revoked or could not find this grant. Reconnect from Settings → Sources; another authorization of the same app can invalidate an earlier grant.',
} as const;

export type ZoomOAuthHint = keyof typeof ZOOM_OAUTH_HINTS;

// https://developers.zoom.us/docs/integrations/oauth-error-messages/
const CODES = new Map<string, ZoomOAuthHint>([
  ['4702', 'client'],
  ['4704', 'client'],
  ['4705', 'request'],
  ['4706', 'request'],
  ['4709', 'redirect'],
  ['4711', 'scopes'],
  ['4717', 'disabled'],
  ['4733', 'expired'],
  ['4734', 'code'],
  ['4735', 'owner'],
  ['4737', 'revoked'],
  ['4738', 'disabled'],
  ['4741', 'revoked'],
]);
// Some Zoom token responses provide only `reason`, without a numeric code.
// Exact matches only: never copy arbitrary reasons or capture their suffixes.
const REASONS = new Map<string, ZoomOAuthHint>([
  ['invalid client', 'client'],
  ['invalid client secret', 'client'],
  ['client id does not match authenticated client', 'client'],
  ['grant type is not supported from token endpoint', 'request'],
  ['client id or client secret is missing', 'request'],
  ['missing grant type', 'request'],
  ['redirect uri mismatch', 'redirect'],
  // Zoom's token endpoint also uses this exact prefix (not a general prefix match).
  // https://devforum.zoom.us/t/zoommarket-place-oauth-not-returning-tokens/78533
  ['invalid request : redirect uri mismatch', 'redirect'],
  ['refresh token invalid', 'scopes'],
  ['the app has been disabled', 'disabled'],
  ['code is expired', 'expired'],
  ['invalid authorization code', 'code'],
  ['the owner of the token does not exist', 'owner'],
  ['can not find the authentication for the access token', 'revoked'],
  ['the token is disabled by admin', 'disabled'],
  ['the token has been revoked', 'revoked'],
]);

export function zoomOAuthHint(url: URL, raw: unknown): ZoomOAuthHint | undefined {
  if (url.origin !== 'https://zoom.us' || url.pathname !== '/oauth/token') return;
  if (typeof raw !== 'object' || raw === null) return;
  const code = 'code' in raw ? raw.code : undefined;
  const byCode =
    typeof code === 'number' || typeof code === 'string' ? CODES.get(String(code)) : undefined;
  if (byCode) return byCode;
  const reason = 'reason' in raw ? raw.reason : undefined;
  if (typeof reason !== 'string' || reason.length > 100) return;
  return REASONS.get(reason.trim().toLowerCase().replace(/\.$/, ''));
}
