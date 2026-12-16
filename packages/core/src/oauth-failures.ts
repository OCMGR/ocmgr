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

export const OAUTH_FAILURES = {
  busy: 'This connection could not refresh its token yet: another refresh is running or this process is at its limit. Nothing was sent to the provider; retry shortly.',
  refresh_required:
    'The OAuth token needs a refresh. Run connection verify without --dry-run, or reconnect from Settings → Sources, then retry the dry run.',
  invalid_grant: 'Reconnect from Settings → Sources.',
  config: 'OAuth app credentials or endpoint configuration are missing or invalid.',
  provider:
    'The OAuth provider could not complete the request; retry or reconnect from Settings → Sources.',
} as const;
