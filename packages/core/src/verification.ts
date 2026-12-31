import {
  ConnectorMonthlyBudgetError,
  ConnectorRateLimitError,
  SHORT_URL_SECRET_MESSAGE,
} from './connector.js';
import { FLARUM_SETUP_MESSAGES, flarumSetupMessage } from './flarum-setup.js';
import { OAUTH_FAILURES, ZOOM_OAUTH_HINTS } from './oauth-failures.js';

/** PostgreSQL's reviewed piece reports every failure to connect the same way. */
export const DATABASE_REFUSED_MESSAGE =
  'Datum could not connect to the database. Check the host, port, database, user, password and SSL setting, and that the database accepts connections from this instance.';

// Only local copy goes into a failure. Never interpolate the kind, URL, provider
// code, exception text or response. The setup form recognises this same finite set.
const advice = new Map<string, string>([
  [
    'github',
    'Check the GitHub organisation and token access or the GitHub App installation and permissions.',
  ],
  ['slack', 'Check the Slack bot token and reinstall the app if its scopes have changed.'],
  ['discourse', 'Check the Discourse forum URL, API key and API username.'],
  [
    'vanilla',
    'Check the Vanilla community URL and that the token can read users, discussions and comments.',
  ],
  ['bevy', 'Check the Bevy HQ administrator key and access to users and chapters.'],
  [
    'gainsight-cc',
    'Check the Gainsight CC region, client credentials and access to the User and Community APIs.',
  ],
  ['gradual', 'Check the Gradual client credentials and access to the selected feeds.'],
  ['bettermode', 'Check the Bettermode app installation, region, network ID and read permissions.'],
  ['circle', 'Check the Circle Admin API v2 token and your plan’s API access.'],
  [
    'verint',
    'Check the Verint community URL, API key, API username and access to users and forums.',
  ],
  ['dev', 'Check the DEV API key and organisation name.'],
  ['stackoverflow', 'Check the Stack Overflow tags and the Stack Exchange key if supplied.'],
  ['discord', 'Check the Discord server ID and that the bot is installed on that server.'],
  ['meetup', 'Check the Meetup group, approved OAuth client and Pro membership access.'],
  ['luma', 'Check the Luma calendar API key and Luma Plus subscription.'],
  ['generic', 'Check the JSON mapping and webhook secret.'],
  ['bigquery', 'Check the BigQuery service account, dataset location and permissions.'],
  ['commonroom', 'Check the Common Room token and room ID.'],
  ['enrichment', 'Check the provider key and access to the configured enrichment service.'],
  ['amplitude', 'Check the Amplitude region and both project keys.'],
  ['segment', 'Check the Segment region and public API token for regulations access.'],
  ['mixpanel', 'Check the Mixpanel region, project and GDPR token.'],
  [
    'posthog-analytics',
    'Check the PostHog project, region or host, and personal API key for read access to persons.',
  ],
  ['piece:hubspot', 'Check that HubSpot grants read access to contacts and companies.'],
  ['piece:reddit', 'Check the Reddit app credentials and access to the selected subreddit.'],
  ['piece:posthog', 'Check the PostHog project, host and personal API key.'],
  ['piece:zoom', 'Check the Zoom account and read scopes for the selected product.'],
  ['piece:calendly', 'Check the Calendly token, user and organisation permissions.'],
  ['piece:youtube', 'Check the YouTube uploads playlist and read access to videos and comments.'],
  ['piece:typeform', 'Check access to the selected Typeform forms and their responses.'],
  ['piece:salesforce', 'Check Salesforce API access and the instance URL.'],
  [
    'piece:snowflake',
    'Check the Snowflake database, warehouse, role and programmatic access token.',
  ],
  ['piece:postgres', 'Check the PostgreSQL host, database and account permissions.'],
  ['piece:s3', 'Check the S3 region, bucket and access key permissions.'],
  ['piece:google-sheets', 'Check the Google account’s access to the selected spreadsheet.'],
]);

export const verificationGuidance = {
  slack: {
    membership: 'Slack omitted channel membership. Check channels:read access and try again.',
    cursor: 'Slack repeated the channel list cursor. Wait briefly and verify again.',
    rate: 'Slack is limiting requests (ratelimited). Wait before verifying again.',
    missing: 'Add a Slack bot token (SLACK_BOT_TOKEN) or connect the Slack app.',
    scope:
      'Slack refused access (missing_scope). Grant users:read to the bot and reinstall the app.',
    token: 'Slack rejected the token. Reconnect the app or replace the bot token.',
    team: 'The token belongs to another Slack workspace. Check the configured team ID or reconnect to the intended workspace.',
  },
  github: {
    missing: 'Add a GitHub token (GITHUB_TOKEN) or connect a GitHub App.',
    suspended:
      'The GitHub App installation is suspended. Ask the organisation owner to restore it.',
    key: 'The GitHub App private key is invalid. Check the app ID and replace the key.',
    permissions:
      'The GitHub App needs more permissions. Review and approve its requested permissions in the organisation settings.',
    instance:
      "This instance's GitHub App is not configured. Reconnect GitHub from Settings → Sources.",
    reconnect: 'Reconnect GitHub from Settings → Sources to install the app again.',
    install: 'Install the GitHub App in the configured organisation, then verify again.',
    control: 'Control refused GitHub App access. Check the installation and cell configuration.',
  },
  discourse: {
    denied:
      'Discourse refused access (HTTP 403). Check that the API username can use the key on this forum.',
    invalid:
      'Discourse returned an unreadable response (invalid_json). Check the forum URL and JSON API access.',
    limit: 'Discourse is limiting requests (too_many_requests). Wait before verifying again.',
    dns: 'The forum address could not be resolved (ENOTFOUND). Check the Discourse hostname and DNS settings.',
    https: 'Use the HTTPS address of the Discourse forum for admin API access.',
  },
  discord: {
    members:
      'Discord denied access to the member list (HTTP 403). Enable Server Members Intent in the Discord application’s Bot settings.',
    instance:
      'Discord denied access to the member list (HTTP 403). Ask the instance operator to enable Server Members Intent.',
  },
  circle: {
    transport:
      'Circle request failed. Check the server’s network access and the format of the API token.',
    headless:
      'Check the Circle Headless token and that the selected member is an administrator of this community.',
    missing: 'Circle Headless Auth token is missing. Add the token for the selected admin.',
    mismatch:
      'The token belongs to a different Circle community. Check the community ID and Admin API v2 token.',
    courses:
      'A selected Circle course is missing or unreadable. Check the course selection and access.',
    unsupported: 'Circle chat access is unsupported. No chat is imported.',
    mismatchChat:
      'The room does not match the selected community chat space. Check the space and room IDs.',
    chat: 'Circle could not verify the selected chat space. Check the room, community and space bindings.',
  },
  'piece:youtube': {
    scope:
      'Reconnect YouTube with youtube.force-ssl. Google requires this permission to read comments and also grants comment management; Datum only reads.',
  },
  'piece:posthog': {
    project: 'Choose a PostHog project before verifying access or importing data.',
  },
  'piece:typeform': {
    form: 'Choose a Typeform form before verifying access or importing responses.',
    rejected:
      'Typeform rejected the access token. Reconnect Typeform or replace the token, then verify again.',
  },
  'piece:snowflake': {
    rejected:
      'Snowflake rejected the programmatic access token. Replace an expired or revoked PAT and verify again.',
    denied:
      'Snowflake denied access. Check the PAT role restriction, SQL grants and account network policy.',
  },
  bigquery: {
    schema:
      'The BigQuery table schema differs. Choose a separate table matching the mapping. Datum leaves existing tables unchanged.',
    access:
      'BigQuery refused access. Check the service account JSON, data editor role on the dataset and job user role on the project.',
    location:
      'BigQuery could not find the table or dataset. Check the project, dataset and location.',
  },
  generic: {
    mapping: 'The JSON mapping is invalid or unavailable.',
    secret:
      'Store the webhook secret with ocmgr connection update --secret-file <credentials.json> (JSON key: secret).',
  },
  commonroom: {
    workspace: 'The token belongs to a different Common Room workspace.',
    inspect: 'Use migration inspect with MCP or a bundle to verify access.',
  },
  enrichment: {
    tool: 'The configured MCP tool or argument is missing, or the tool requires additional arguments.',
    key: 'The provider did not accept the key. Check the key and account access.',
  },
} as const;

const reasons = {
  unauthorized: 'Authentication failed (HTTP 401). Reconnect or replace the credential.',
  forbidden: 'The provider denied access (HTTP 403).',
  notFound: 'The API endpoint or selected resource was not found (HTTP 404).',
  request: 'The provider rejected the request. Check the connection settings.',
  refused: 'The provider refused the credentials or access permissions.',
  response: 'The API returned an unreadable or unexpected response.',
  config: 'The saved settings are invalid. Review the required fields and save again.',
  unknown: 'Verification failed.',
  limit: 'The provider is limiting requests. Wait before verifying again.',
  budget:
    'The monthly API allowance is exhausted. Wait for the next allowance or review the request budget.',
  timeout: 'The verification request timed out. Check connectivity and retry.',
  redirect: 'The provider redirected the request. Check the final HTTPS address and verify again.',
  network: 'Datum could not reach the provider. Check the server’s network access and try again.',
  unavailable: 'The service is temporarily unavailable. Try verifying again later.',
  install:
    'The connector is not installed. Ask the instance operator to install the pinned version.',
  busy: 'Verification could not start because another operation is running. Retry shortly.',
} as const;
type Reason = keyof typeof reasons;

/** Clients can keep their existing local diagnostics without exposing them during verification. */
export class ConnectorRequestError extends Error {
  constructor(
    readonly reason: 'network' | 'timeout' | 'response' | 'redirect' | number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function reasonFor(error: unknown): Reason {
  if (error instanceof ConnectorRequestError)
    return typeof error.reason === 'number' ? reasonFor({ status: error.reason }) : error.reason;
  if (error instanceof ConnectorMonthlyBudgetError) return 'budget';
  if (error instanceof ConnectorRateLimitError) return 'limit';
  if (!error || typeof error !== 'object') return 'unknown';
  const status = 'status' in error ? error.status : undefined;
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 429) return 'limit';
  if (status === 408 || status === 504) return 'timeout';
  if (typeof status === 'number' && status >= 500 && status < 600) return 'unavailable';
  if (typeof status === 'number' && status >= 400 && status < 500) return 'request';
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'ResponseBodyTimeoutError')
      return 'timeout';
    if (error.name === 'ResponseBodyLimitError') return 'response';
    if (error.name === 'ZodError' || error instanceof SyntaxError) return 'response';
    if (error.name === 'PieceNotInstalledError') return 'install';
    if (error.message === 'fetch failed') return 'network';
    if ('code' in error) {
      if (error.code === 'network') return 'network';
      if (error.code === 'invalid_json' || error.code === 'response_too_large') return 'response';
    }
  }
  return 'unknown';
}

const SLACK_OUTAGES = new Set(['service_unavailable', 'internal_error', 'fatal_error']);

/**
 * Whether the provider did not answer, or answered that it cannot serve now:
 * the same request can succeed later. A refusal and an unreadable answer are not.
 */
export function providerUnavailable(error: unknown): boolean {
  const reasons: Reason[] = [];
  for (let e = error, depth = 0; e instanceof Error && depth < 6; e = e.cause, depth++) {
    // A client can report a body over its limit as a server error.
    if (e.name === 'ResponseBodyLimitError') return false;
    // An address that we refuse to call reaches us as a failed fetch.
    if (e.name === 'EgressDestinationError') return 'lookupFailed' in e && e.lookupFailed === true;
    const down =
      // The client saw the answer, and says so.
      ('unavailable' in e && e.unavailable === true) ||
      // Undici's word for a connection that closed in the middle of a body.
      (e instanceof TypeError && e.message === 'terminated') ||
      // Slack answers 200 with these.
      (e.name === 'SlackApiError' && 'code' in e && SLACK_OUTAGES.has(String(e.code)));
    reasons.push(down ? 'unavailable' : reasonFor(e));
  }
  return reasons.some((r) => r === 'network' || r === 'timeout' || r === 'unavailable');
}

export function verificationFailure(
  kind: string,
  error?: unknown,
  reason: Reason = reasonFor(error),
): string {
  const message = reasons[reason];
  if (
    [
      'limit',
      'budget',
      'timeout',
      'redirect',
      'network',
      'unavailable',
      'install',
      'busy',
    ].includes(reason)
  )
    return message;
  return (
    message +
    ' ' +
    (advice.get(kind) ?? 'Check the connection settings and access permissions, then try again.')
  );
}

// These two connectors discover the account during create, before verify runs.
const lookup = {
  circle: {
    missing: 'Add your Circle Admin API v2 token.',
    prefix: 'Could not find your Circle community. ',
    response:
      'Circle did not return a valid community ID. Check API access or enter the Community ID in advanced settings.',
  },
  'piece:calendly': {
    missing: 'Connect Calendly or add a personal access token to find your user and organisation.',
    prefix: 'Could not find your Calendly account. ',
    response:
      'Check users:read permission or enter the user and organisation URIs in advanced settings.',
  },
};
type LookupKind = keyof typeof lookup;
export function accountLookupFailure(
  kind: LookupKind,
  reason: 'missing' | 'network' | 'timeout' | 'response' | number,
) {
  const text = lookup[kind];
  if (reason === 'missing') return text.missing;
  const cause = typeof reason === 'number' ? reasonFor({ status: reason }) : reason;
  if (cause === 'response') return text.prefix + text.response;
  const hint =
    kind === 'circle' ? advice.get(kind) : 'Check the Calendly token and users:read permission.';
  return (
    text.prefix +
    reasons[cause] +
    (['limit', 'timeout', 'network', 'unavailable'].includes(cause) ? '' : ` ${hint}`)
  );
}

/** A stored credential is not sent to a new enrichment provider or MCP server. */
export const ENRICHMENT_MOVED_MESSAGES = {
  apiKey:
    'The stored API key or token was given for the previous provider or server address. Enter the one for the new address.',
  clientSecret:
    'The stored OAuth client secret was given for the previous server address. Enter the client ID and client secret for the new address, or only the client ID if it has no secret.',
} as const;

export function sourceSaveGuidance(kind: string, value: unknown): string | undefined {
  if (kind === 'flarum') return flarumSetupMessage(value);
  if (kind === 'enrichment')
    return Object.values(ENRICHMENT_MOVED_MESSAGES).find((message) => message === value);
  if (kind !== 'circle' && kind !== 'piece:calendly') return undefined;
  const cases = [
    'missing',
    'network',
    'timeout',
    'response',
    400,
    401,
    403,
    404,
    429,
    500,
    0,
  ] as const;
  return cases
    .map((reason) => accountLookupFailure(kind, reason))
    .find((message) => message === value);
}

/** Reconstruct the text from a closed set even if an older server reflects extra diagnostics. */
export function setupVerificationMessage(
  kind: string,
  value: unknown,
  details: Record<string, unknown>,
): string {
  if (kind === 'flarum') return flarumSetupMessage(value) ?? FLARUM_SETUP_MESSAGES.unknown;
  if (details.gatewaySecret === 'too_short') return SHORT_URL_SECRET_MESSAGE;
  if (
    kind === 'github' &&
    Array.isArray(details.missingPermissions) &&
    details.missingPermissions.length
  )
    return verificationGuidance.github.permissions;
  if (kind === 'slack' && details.teamIdMatches === false) return verificationGuidance.slack.team;
  if (kind === 'circle' && Array.isArray(details.unusableCourses) && details.unusableCourses.length)
    return verificationGuidance.circle.courses;
  if (kind === 'circle' && details.chatAccess) {
    const chat = details.chatAccess;
    if (typeof chat === 'object' && 'status' in chat) {
      if (chat.status === 'unsupported') return verificationGuidance.circle.unsupported;
      if (chat.status === 'mismatch') return verificationGuidance.circle.mismatchChat;
    }
    return verificationGuidance.circle.chat;
  }
  if (details.retryable === true) return reasons.busy;
  if (Array.isArray(details.missing) && details.missing.length)
    return 'Required inputs are missing. Complete the connection settings and authorization, then verify again.';
  if (Object.hasOwn(verificationGuidance, kind)) {
    const specific = verificationGuidance[kind as keyof typeof verificationGuidance];
    const match = Object.values(specific).find((message) => message === value);
    if (match) return match;
  }
  for (const reason of Object.keys(reasons) as Reason[]) {
    const message = verificationFailure(kind, undefined, reason);
    if (message === value) return message;
  }
  const oauth = Object.values(OAUTH_FAILURES).find((message) => message === value);
  if (oauth) return oauth;
  if (kind === 'piece:zoom') {
    const zoom = Object.values(ZOOM_OAUTH_HINTS).find((message) => message === value);
    if (zoom) return zoom;
  }
  if (
    kind.startsWith('piece:') &&
    (value === 'The piece rejected these credentials.' || value === DATABASE_REFUSED_MESSAGE)
  )
    return verificationFailure(kind, undefined, 'refused');
  return verificationFailure(kind);
}
