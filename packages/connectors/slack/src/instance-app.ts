/**
 * The instance's own Slack app (ADR 0026's amendment).
 *
 * On an instance that configures one, an owner connects Slack by approving
 * OCMGR's public Slack app in their workspace, instead of creating an app of
 * their own from a manifest. The app's client ID, client secret and signing
 * secret are instance secrets read from the environment and never stored in a
 * workspace vault. The bot token Slack returns belongs to that one workspace
 * and is stored like any other connection's.
 *
 * What the vault holds beside the token is `app_owner: instance` and an
 * `instance_grant`: an HMAC, keyed from the instance's own secret, over this
 * app, this connection and the Slack team the install returned. An admin can
 * write any credential or config value through `update_connection`, so the
 * instance's signing secret is supplied only while the grant matches.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SlackInstanceApp {
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  /** Derived from `OCMGR_AUTH_SECRET`; signs connection grants. */
  grantKey: Buffer;
}

/** The variables, in the order `doctor` and `.env.example` list them. */
export const SLACK_INSTANCE_APP_ENV = [
  'OCMGR_SLACK_APP_ID',
  'OCMGR_SLACK_APP_CLIENT_ID',
  'OCMGR_SLACK_APP_CLIENT_SECRET',
  'OCMGR_SLACK_APP_SIGNING_SECRET',
] as const;

/** Thrown when an instance connection's grant does not hold. */
export class SlackInstanceAppError extends Error {
  override readonly name = 'SlackInstanceAppError';
}

/**
 * The configured app, or `undefined` when any variable is missing: half an app
 * is no app, and connecting then offers the customer-owned manifest flow.
 */
export function slackInstanceApp(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SlackInstanceApp | undefined {
  const values = SLACK_INSTANCE_APP_ENV.map((name) => env[name]?.trim() ?? '');
  const authSecret = env.OCMGR_AUTH_SECRET ?? '';
  if (values.some((v) => v === '') || authSecret.length < 32) return undefined;
  const [appId, clientId, clientSecret, signingSecret] = values as [string, string, string, string];
  if (!/^A[A-Z0-9]{2,}$/.test(appId)) return undefined;
  return {
    appId,
    clientId,
    clientSecret,
    signingSecret,
    grantKey: createHmac('sha256', authSecret).update('ocmgr instance app grant v1').digest(),
  };
}

/** The grant the connect flow stores; bound to app, connection and Slack team. */
export function slackInstanceGrant(
  app: Pick<SlackInstanceApp, 'appId' | 'grantKey'>,
  connectionId: string,
  teamId: string,
): string {
  return createHmac('sha256', app.grantKey)
    .update(`slack\0${app.appId}\0${connectionId.toLowerCase()}\0${teamId}`)
    .digest('base64url');
}

/** The credential names an instance app supplies; never stored for such a connection. */
export const SLACK_APP_CREDENTIAL_NAMES = [
  'clientId',
  'clientSecret',
  'signingSecret',
  'configToken',
] as const;

/**
 * A connection's effective app credentials. A customer-owned connection's are
 * its stored ones, unchanged. An instance connection gets the instance app's,
 * only while its grant matches this connection and its pinned team.
 */
export function slackAppCredentials(
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  teamId: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> {
  if (credentials.app_owner !== 'instance') return credentials;
  const app = slackInstanceApp(env);
  if (!app)
    throw new SlackInstanceAppError(
      "This instance's Slack app is not configured. Reconnect Slack from Settings → Sources.",
    );
  const grant = credentials.instance_grant ?? '';
  const expected = teamId ? Buffer.from(slackInstanceGrant(app, connectionId, teamId)) : undefined;
  if (
    !expected ||
    grant.length !== expected.length ||
    !timingSafeEqual(Buffer.from(grant), expected)
  )
    throw new SlackInstanceAppError(
      'Reconnect Slack from Settings → Sources to install the app again.',
    );
  const out: Record<string, string> = { ...credentials };
  for (const name of SLACK_APP_CREDENTIAL_NAMES) delete out[name];
  return {
    ...out,
    clientId: app.clientId,
    clientSecret: app.clientSecret,
    signingSecret: app.signingSecret,
  };
}
