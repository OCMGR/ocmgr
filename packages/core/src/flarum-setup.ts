/** Historical live test version. Compatibility is determined by the connector. */
export const FLARUM_SUPPORTED_BETA = '2.1.0-beta.4';

/** Only fixed, value-free guidance may cross the credential-bearing setup form. */
export const FLARUM_SETUP_MESSAGES = {
  unsupported:
    'This forum runs an unsupported Flarum version. Datum supports stable 1.8.x and 2.x releases, plus numbered 2.x betas and release candidates. Changing the version selection cannot override the server.',
  hidden:
    'This forum hides its version. Choose Flarum version in Advanced settings and verify again.',
  mismatch:
    'Flarum reported a different version than the one selected. Clear Flarum version in Advanced settings to detect it automatically.',
  root: 'Flarum reported a different forum root. Use the forum’s public HTTPS address, including any subdirectory.',
  url: 'Enter the HTTPS forum root without credentials, a query string or a fragment.',
  userId: 'Enter a numeric API user ID or leave it blank for an account access token.',
  actor:
    'The token does not match the configured user. Check the dedicated API user ID in Advanced settings.',
  anonymous:
    'Flarum did not identify a signed-in user. Check the token type and use a token from the intended account.',
  token: 'Enter a valid Flarum token without spaces or an Authorization header.',
  unauthorized:
    'Flarum rejected authentication (HTTP 401). Check the token type and replace the token if it has expired or been revoked.',
  forbidden:
    'Flarum denied access to the forum (HTTP 403). Check that the account can view the forum.',
  users:
    'Flarum denied access to the user list (HTTP 403). Ask a forum administrator to grant the account permission to search users.',
  notFound: 'Flarum’s API was not found (HTTP 404). Enter the forum root without the /api suffix.',
  unavailable:
    'Flarum is temporarily unavailable or limiting requests. Wait a few minutes and verify again.',
  redirect: 'The forum redirected the request. Enter its final HTTPS address and verify again.',
  timeout:
    'Flarum did not respond within 30 seconds. Check that the forum is online and try again.',
  unreachable:
    'Datum could not reach Flarum. Check the HTTPS forum root and whether the Datum server can reach it.',
  response:
    'Flarum returned an invalid or oversized API response. Check the forum root and that the API is accessible.',
  unknown:
    'Datum could not verify Flarum access. Check the forum root, token type and account permissions, then retry.',
} as const;

/** Return our own copy. A familiar prefix with appended diagnostics is still unsafe. */
export function flarumSetupMessage(value: unknown): string | undefined {
  return Object.values(FLARUM_SETUP_MESSAGES).find((message) => message === value);
}
