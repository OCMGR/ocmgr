/**
 * The instance's own GitHub App (ADR 0026's amendment).
 *
 * On an instance that configures one, an owner connects GitHub by installing
 * OCMGR's public GitHub App on their organisation, instead of creating an app of
 * their own through the manifest flow. The app's credentials are instance
 * secrets read from the environment. They never enter a workspace vault, and
 * they never travel in a connection's credentials object outside this process.
 *
 * What the vault holds for such a connection is `app_owner: instance` and an
 * `instance_grant`: an HMAC, keyed from the instance's own secret, over this
 * app, this connection and the installation the connect flow proved the owner
 * controls. An admin can write any credential or config value through
 * `update_connection`, so neither field alone can be trusted to choose an
 * installation; the grant can only be minted by the server. Pointing a
 * connection at another workspace's installation therefore fails here, before a
 * token is ever requested.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  appBrokerConfigured,
  policyFetch,
  readJsonBounded,
  requiresAppBroker,
} from '@ocmgr/egress';
import { z } from 'zod';
import { GitHubAppError } from './errors.js';

export interface GitHubInstanceApp {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  pem?: string;
  webhookSecret: string;
  /** Derived from `OCMGR_AUTH_SECRET`; signs connection grants. */
  grantKey: Buffer;
}

/** The variables, in the order `doctor` and `.env.example` list them. */
export const GITHUB_INSTANCE_APP_ENV = [
  'OCMGR_GITHUB_APP_ID',
  'OCMGR_GITHUB_APP_SLUG',
  'OCMGR_GITHUB_APP_CLIENT_ID',
  'OCMGR_GITHUB_APP_CLIENT_SECRET',
  'OCMGR_GITHUB_APP_PRIVATE_KEY',
  'OCMGR_GITHUB_APP_WEBHOOK_SECRET',
] as const;

/**
 * Self-hosted apps sign locally. Hosted cells need a configured broker and
 * retain only the public app identifiers, webhook secret and grant key.
 */
export function githubInstanceApp(
  env: Readonly<Record<string, string | undefined>> = process.env,
): GitHubInstanceApp | undefined {
  const values = GITHUB_INSTANCE_APP_ENV.map((name) => env[name]?.trim() ?? '');
  const authSecret = env.OCMGR_AUTH_SECRET ?? '';
  const hosted = requiresAppBroker(env);
  if (hosted && (!appBrokerConfigured(env) || env.OCMGR_GITHUB_APP_PRIVATE_KEY)) return undefined;
  if (authSecret.length < 32) return undefined;
  const [appId, slug, clientId, clientSecret, pem, webhookSecret] = values as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!clientId || !webhookSecret || (!hosted && (!clientSecret || !pem))) return undefined;
  if (!/^[0-9]+$/.test(appId) || !/^[a-zA-Z0-9-]+$/.test(slug)) return undefined;
  return {
    appId,
    slug,
    clientId,
    clientSecret: hosted ? '' : clientSecret,
    // Hosting dashboards often flatten a PEM to one line with literal `\n`.
    ...(!hosted ? { pem: pem.includes('\\n') ? pem.replaceAll('\\n', '\n') : pem } : {}),
    webhookSecret,
    grantKey: createHmac('sha256', authSecret).update('ocmgr instance app grant v1').digest(),
  };
}

/** The grant the connect flow stores; bound to app, connection and installation. */
export function githubInstanceGrant(
  app: Pick<GitHubInstanceApp, 'appId' | 'grantKey'>,
  connectionId: string,
  installationId: number,
): string {
  return createHmac('sha256', app.grantKey)
    .update(`github:org-admin\0${app.appId}\0${connectionId.toLowerCase()}\0${installationId}`)
    .digest('base64url');
}

/** The credential names an instance app supplies; never stored for such a connection. */
export const GITHUB_APP_CREDENTIAL_NAMES = [
  'app_id',
  'pem',
  'webhook_secret',
  'client_id',
  'client_secret',
] as const;

/**
 * A connection's effective app credentials. A customer-owned connection's are
 * its stored ones, unchanged. An instance connection gets the instance app's,
 * only while its grant matches this connection and its installation.
 */
export function githubAppCredentials(
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  installationId: number | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> {
  if (credentials.app_owner !== 'instance') return credentials;
  const app = githubInstanceApp(env);
  if (!app)
    throw new GitHubAppError(
      "This instance's GitHub App is not configured. Reconnect GitHub from Settings → Sources.",
    );
  const grant = credentials.instance_grant ?? '';
  const expected = installationId
    ? Buffer.from(githubInstanceGrant(app, connectionId, installationId))
    : undefined;
  if (
    !expected ||
    grant.length !== expected.length ||
    !timingSafeEqual(Buffer.from(grant), expected)
  )
    throw new GitHubAppError('Reconnect GitHub from Settings → Sources to install the app again.');
  const out: Record<string, string> = { ...credentials };
  for (const name of GITHUB_APP_CREDENTIAL_NAMES) delete out[name];
  return {
    ...out,
    app_id: app.appId,
    ...(app.pem ? { pem: app.pem } : {}),
    webhook_secret: app.webhookSecret,
    client_id: app.clientId,
    client_secret: app.clientSecret,
  };
}

async function githubJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  what: string,
  missingMembership = false,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new GitHubAppError(`GitHub could not be reached to ${what}.`);
  }
  if (missingMembership && (response.status === 403 || response.status === 404)) {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!response.ok) throw new GitHubAppError(`GitHub refused to ${what} (${response.status}).`);
  try {
    return await readJsonBounded(response);
  } catch {
    throw new GitHubAppError(`GitHub returned unreadable data when asked to ${what}.`);
  }
}

/**
 * Exchange the code from the user-authorisation leg for a user access token.
 * The token proves who installed the app; it is used once and never stored.
 */
export async function exchangeGitHubUserCode(
  app: Pick<GitHubInstanceApp, 'clientId' | 'clientSecret'>,
  code: string,
  redirectUri: string,
  fetcher: typeof fetch = policyFetch,
): Promise<string> {
  const parsed = z.object({ access_token: z.string().min(1) }).safeParse(
    await githubJson(
      fetcher,
      'https://github.com/login/oauth/access_token',
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          code,
          redirect_uri: redirectUri,
        }).toString(),
      },
      'authorise this sign-in',
    ),
  );
  if (!parsed.success)
    throw new GitHubAppError('GitHub did not authorise this sign-in. Start again.');
  return parsed.data.access_token;
}

/**
 * Whether the person behind a user token can administer this installation.
 *
 * GitHub's setup redirect carries an `installation_id` anyone can type, so it is
 * never trusted on its own. GitHub lists installations visible even through
 * read access to a single repository. Binding the organisation-wide app grant
 * additionally requires an active administrator of the installation's org.
 */
export async function userHasGitHubInstallation(
  userToken: string,
  installationId: number,
  fetcher: typeof fetch = policyFetch,
): Promise<{ login: string } | undefined> {
  const Page = z.object({
    installations: z.array(
      z.object({ id: z.number().int().positive(), account: z.object({ login: z.string() }) }),
    ),
  });
  const init = {
    method: 'GET',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${userToken}`,
      'x-github-api-version': '2022-11-28',
    },
  };
  for (let page = 1; page <= 10; page++) {
    const parsed = Page.safeParse(
      await githubJson(
        fetcher,
        `https://api.github.com/user/installations?per_page=100&page=${page}`,
        init,
        'list your installations',
      ),
    );
    if (!parsed.success) throw new GitHubAppError('GitHub returned invalid installations.');
    const found = parsed.data.installations.find((row) => row.id === installationId);
    if (found) {
      const login = found.account.login;
      const membership = z
        .object({
          state: z.literal('active'),
          role: z.literal('admin'),
          organization: z.object({ login: z.string() }),
        })
        .safeParse(
          await githubJson(
            fetcher,
            `https://api.github.com/user/memberships/orgs/${encodeURIComponent(login)}`,
            init,
            'check your organisation role',
            true,
          ),
        );
      return membership.success &&
        membership.data.organization.login.toLowerCase() === login.toLowerCase()
        ? { login }
        : undefined;
    }
    if (parsed.data.installations.length < 100) break;
  }
  return undefined;
}
