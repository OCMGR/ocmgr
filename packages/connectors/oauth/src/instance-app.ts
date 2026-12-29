/**
 * The instance's own OAuth app for a piece connector (ADR 0026's amendment).
 * For HubSpot, an owner connects by approving OCMGR's public HubSpot app in
 * their portal, instead of registering an app first.
 *
 * The app's client ID and secret are instance secrets read from the
 * environment. They never enter a workspace vault, and the piece runtime never
 * sees them (it is handed access tokens only). What the vault holds beside the
 * tokens is `app_owner: instance` and an `instance_grant`: an HMAC, keyed from
 * the instance's own secret, over this app, this connection and the provider
 * tenant (HubSpot's portal ID), when the kind requires one. Calendly binds the
 * authorized user and organisation because OAuth webhooks share the app key.
 * Typeform uses its own signing key and URL per connection. Google Sheets is a
 * write-only sink with no webhooks, so its grant binds only app and connection.
 * An admin can write
 * any credential or config value through `update_connection`, so the instance's
 * client secret is supplied to a refresh only while the grant matches.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface OAuthInstanceApp {
  kind: OAuthInstanceKind;
  appId: string;
  clientId: string;
  clientSecret: string;
  /** Derived from `OCMGR_AUTH_SECRET`; signs connection grants. */
  grantKey: Buffer;
}

export type OAuthInstanceKind =
  | 'piece:hubspot'
  | 'piece:typeform'
  | 'piece:calendly'
  | 'piece:google-sheets';

/** Named fields keep app identity independent of any additional required secrets. */
const APP_DEFINITIONS = {
  'piece:calendly': {
    appId: 'OCMGR_CALENDLY_APP_CLIENT_ID',
    numericAppId: false,
    clientId: 'OCMGR_CALENDLY_APP_CLIENT_ID',
    clientSecret: 'OCMGR_CALENDLY_APP_CLIENT_SECRET',
  },
  'piece:hubspot': {
    appId: 'OCMGR_HUBSPOT_APP_ID',
    numericAppId: true,
    clientId: 'OCMGR_HUBSPOT_APP_CLIENT_ID',
    clientSecret: 'OCMGR_HUBSPOT_APP_CLIENT_SECRET',
  },
  'piece:typeform': {
    appId: 'OCMGR_TYPEFORM_APP_CLIENT_ID',
    numericAppId: false,
    clientId: 'OCMGR_TYPEFORM_APP_CLIENT_ID',
    clientSecret: 'OCMGR_TYPEFORM_APP_CLIENT_SECRET',
  },
  'piece:google-sheets': {
    appId: 'OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID',
    numericAppId: false,
    clientId: 'OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID',
    clientSecret: 'OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET',
  },
} as const;

/** Each kind's variables, in the order `doctor` and `.env.example` list them. */
export const OAUTH_INSTANCE_APP_ENV = {
  'piece:calendly': [
    'OCMGR_CALENDLY_APP_CLIENT_ID',
    'OCMGR_CALENDLY_APP_CLIENT_SECRET',
    'OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY',
  ],
  'piece:hubspot': [
    'OCMGR_HUBSPOT_APP_ID',
    'OCMGR_HUBSPOT_APP_CLIENT_ID',
    'OCMGR_HUBSPOT_APP_CLIENT_SECRET',
  ],
  'piece:typeform': ['OCMGR_TYPEFORM_APP_CLIENT_ID', 'OCMGR_TYPEFORM_APP_CLIENT_SECRET'],
  'piece:google-sheets': [
    'OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID',
    'OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET',
  ],
} as const satisfies Record<OAuthInstanceKind, readonly string[]>;

/** The config key for tenant routing, or null for per-connection webhooks. */
export const OAUTH_INSTANCE_TENANT_KEY = {
  'piece:hubspot': 'hubspotPortalId',
  'piece:typeform': null,
  'piece:calendly': null,
  // drive.file is per-file access for the consenting user; there is no
  // provider tenant to route or bind.
  'piece:google-sheets': null,
} as const satisfies Record<OAuthInstanceKind, string | null>;

/** Thrown when an instance connection's grant does not hold. */
export class OAuthInstanceAppError extends Error {
  override readonly name = 'OAuthInstanceAppError';
}

export function isOAuthInstanceKind(kind: string): kind is OAuthInstanceKind {
  return Object.hasOwn(OAUTH_INSTANCE_APP_ENV, kind);
}

/**
 * The configured app for a kind, or `undefined` when any variable is missing:
 * half an app is no app, and the kind's existing authentication path remains.
 */
export function oauthInstanceApp(
  kind: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OAuthInstanceApp | undefined {
  return configuredApp(kind, env, false);
}

// Only provider-specific keys may leave the session host. The original
// instance key signed every grant issued before its kind had a key of its own.
const INSTANCE_DOMAIN = 'ocmgr instance app grant v1';
const workerGrants: Record<OAuthInstanceKind, { name: string; domain: string }> = {
  'piece:calendly': {
    name: 'OCMGR_CALENDLY_APP_GRANT_KEY',
    domain: 'ocmgr calendly grant v1',
  },
  'piece:google-sheets': {
    name: 'OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY',
    domain: 'ocmgr google sheets grant v1',
  },
  'piece:hubspot': {
    name: 'OCMGR_HUBSPOT_APP_GRANT_KEY',
    domain: 'ocmgr hubspot grant v1',
  },
  'piece:typeform': {
    name: 'OCMGR_TYPEFORM_APP_GRANT_KEY',
    domain: 'ocmgr typeform grant v1',
  },
};

function configuredApp(
  kind: string,
  env: Readonly<Record<string, string | undefined>>,
  refresh: boolean,
): OAuthInstanceApp | undefined {
  if (!isOAuthInstanceKind(kind)) return undefined;
  const definition = APP_DEFINITIONS[kind];
  const appId = env[definition.appId]?.trim() ?? '';
  const clientId = env[definition.clientId]?.trim() ?? '';
  const clientSecret = env[definition.clientSecret]?.trim() ?? '';
  if (!appId || !clientId || !clientSecret) return undefined;
  const authSecret = env.OCMGR_AUTH_SECRET ?? '';
  const worker = workerGrants[kind];
  let grantKey: Buffer;
  if (authSecret.length >= 32) {
    if (OAUTH_INSTANCE_APP_ENV[kind].some((name) => !env[name]?.trim())) return undefined;
    grantKey = createHmac('sha256', authSecret).update(worker.domain).digest();
  } else {
    // A separate worker only refreshes, so it needs no webhook signing key.
    if (!refresh || authSecret) return undefined;
    const key = env[worker.name] ?? '';
    if (!/^[a-f0-9]{64}$/.test(key)) return undefined;
    grantKey = Buffer.from(key, 'hex');
  }
  if (definition.numericAppId && !/^[0-9]+$/.test(appId)) return undefined;
  return {
    kind,
    appId,
    clientId,
    clientSecret,
    grantKey,
  };
}

/**
 * The app with the key older grants were signed with, on the session host alone.
 * That key covers every provider, so it never reaches a separate pieces host.
 * Sheets grants were always signed with their own.
 */
function olderGrantApp(
  app: OAuthInstanceApp,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OAuthInstanceApp | undefined {
  const secret = env.OCMGR_AUTH_SECRET ?? '';
  if (app.kind === 'piece:google-sheets' || secret.length < 32) return undefined;
  return { ...app, grantKey: createHmac('sha256', secret).update(INSTANCE_DOMAIN).digest() };
}

/** The grant the connect flow stores; bound to app, connection and provider tenant. */
export function oauthInstanceGrant(
  app: Pick<OAuthInstanceApp, 'kind' | 'appId' | 'grantKey'>,
  connectionId: string,
  tenantId?: string,
): string {
  const tenantKey = OAUTH_INSTANCE_TENANT_KEY[app.kind];
  if (tenantKey !== null && !tenantId)
    throw new OAuthInstanceAppError('A provider tenant is required for this app.');
  return createHmac('sha256', app.grantKey)
    .update(
      `${app.kind}\0${app.appId}\0${connectionId.toLowerCase()}${tenantKey === null ? '' : `\0${tenantId}`}`,
    )
    .digest('base64url');
}

/** Calendly's token exchange names the owner and organisation that consented. */
export function calendlyAccountGrant(
  app: OAuthInstanceApp,
  connectionId: string,
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  if (
    app.kind !== 'piece:calendly' ||
    typeof config.user !== 'string' ||
    typeof config.organization !== 'string' ||
    !/^https:\/\/api\.calendly\.com\/users\/[A-Za-z0-9-]{1,64}$/.test(config.user) ||
    !/^https:\/\/api\.calendly\.com\/organizations\/[A-Za-z0-9-]{1,64}$/.test(config.organization)
  )
    return undefined;
  return createHmac('sha256', app.grantKey)
    .update(
      JSON.stringify([
        app.kind,
        app.appId,
        connectionId.toLowerCase(),
        config.user,
        config.organization,
      ]),
    )
    .digest('base64url');
}

function grantMatches(stored: string | undefined, expected: string | undefined): boolean {
  if (!stored || !expected) return false;
  const actual = Buffer.from(stored);
  const target = Buffer.from(expected);
  return actual.length === target.length && timingSafeEqual(actual, target);
}

export function hasCalendlyAccountGrant(
  connectionId: string,
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
): boolean {
  if (credentials.app_owner !== 'instance') return false;
  const app = oauthInstanceApp('piece:calendly');
  return (
    app !== undefined &&
    [app, olderGrantApp(app)].some(
      (candidate) =>
        candidate !== undefined &&
        grantMatches(
          credentials.instance_grant,
          calendlyAccountGrant(candidate, connectionId, config),
        ),
    )
  );
}

/** Only consent bound to this account can authorize the app-wide webhook signature. */
export function calendlyWebhookGrantMatches(
  connectionId: string,
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
  payload: unknown,
): boolean {
  return (
    !credentials.apiKey &&
    hasCalendlyAccountGrant(connectionId, config, credentials) &&
    calendlyWebhookAccountMatches(config, payload)
  );
}

/** Signed creator and hosts are provider evidence in the received envelope. */
export function calendlyWebhookAccountMatches(
  config: Readonly<Record<string, unknown>>,
  payload: unknown,
): boolean {
  return (
    !!payload &&
    typeof payload === 'object' &&
    'created_by' in payload &&
    typeof config.user === 'string' &&
    payload.created_by === config.user &&
    calendlyWebhookSelectionMatches(config, payload)
  );
}

export function calendlyWebhookSelectionMatches(
  config: Readonly<Record<string, unknown>>,
  payload: unknown,
): boolean {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('event' in payload) ||
    (payload.event !== 'invitee.created' && payload.event !== 'invitee.canceled')
  )
    return false;
  if (config.scope === 'organization') return true;
  const event = (payload as { payload?: { scheduled_event?: { event_memberships?: unknown } } })
    .payload?.scheduled_event;
  const hosts = event?.event_memberships;
  return (
    typeof config.user === 'string' &&
    Array.isArray(hosts) &&
    hosts.some((host) => host?.user === config.user)
  );
}

/** The credential names an instance app supplies; never stored for such a connection. */
export const OAUTH_APP_CREDENTIAL_NAMES = ['clientId', 'clientSecret'] as const;

/**
 * Which app connecting this connection uses: the instance's, when it offers one
 * and the connection has none of its own (or says `app: instance`).
 */
export function usesOAuthInstanceApp(
  kind: string,
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (kind === 'piece:calendly' && credentials.apiKey) return false;
  return (
    oauthInstanceApp(kind, env) !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' &&
        (credentials.app_owner === 'instance' ||
          (!credentials.clientId && !credentials.clientSecret))))
  );
}

/**
 * A connection's effective credentials for a token request. A customer-owned
 * connection's are its stored ones, unchanged. An instance connection gets the
 * instance app's client ID and secret, only while its grant matches this
 * connection and the tenant its config pins.
 */
export function oauthAppCredentials(
  kind: string,
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  config: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> {
  if (credentials.app_owner !== 'instance') return credentials;
  if (config.app === 'customer')
    throw new OAuthInstanceAppError('Reconnect this connection with the selected customer app.');
  const reconnect =
    kind === 'piece:google-sheets'
      ? 'Reconnect Google Sheets from Destinations.'
      : 'Reconnect this source from Settings → Sources.';
  const app = configuredApp(kind, env, true);
  if (!app) throw new OAuthInstanceAppError(`This instance's app is not configured. ${reconnect}`);
  const tenantKey = OAUTH_INSTANCE_TENANT_KEY[app.kind];
  const pinned = tenantKey === null ? undefined : config[tenantKey];
  const tenantId = typeof pinned === 'string' || typeof pinned === 'number' ? String(pinned) : '';
  // Connection-bound Calendly grants allow token refresh. App-signed intake
  // requires an account-bound grant from consent.
  const valid = [app, olderGrantApp(app, env)].some(
    (candidate) =>
      candidate !== undefined &&
      (((tenantKey === null || tenantId !== '') &&
        grantMatches(
          credentials.instance_grant,
          oauthInstanceGrant(candidate, connectionId, tenantId),
        )) ||
        grantMatches(
          credentials.instance_grant,
          calendlyAccountGrant(candidate, connectionId, config),
        )),
  );
  if (!valid) throw new OAuthInstanceAppError(reconnect);
  return { ...credentials, clientId: app.clientId, clientSecret: app.clientSecret };
}

/** What may be stored for an instance connection: the record without the app's credentials. */
export function withoutOAuthAppCredentials(
  credentials: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = { ...credentials };
  if (out.app_owner === 'instance') for (const name of OAUTH_APP_CREDENTIAL_NAMES) delete out[name];
  return out;
}
