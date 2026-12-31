/** GitHub App credentials and manifest conversion. Never log credential responses. */
import { createHash, sign } from 'node:crypto';
import {
  type ConnectorContext,
  ConnectorSetupError,
  connectorRetryAfterMs,
  textPrefix,
} from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
  requestAppBroker,
} from '@ocmgr/egress';
import { z } from 'zod';
import type { GitHubConfig } from './config.js';

import { GitHubAppError } from './errors.js';
import { githubAppCredentials } from './instance-app.js';

export { GitHubAppError } from './errors.js';
export { verifyGitHubSignature } from './signature.js';

/** Permissions used by org members and repository streams. */
export const GITHUB_APP_PERMISSIONS = {
  members: 'read',
  metadata: 'read',
  issues: 'read',
  pull_requests: 'read',
  discussions: 'read',
  contents: 'read',
} as const;
export const GITHUB_APP_EVENTS = [
  'star',
  'issues',
  'issue_comment',
  'pull_request_review_comment',
  'pull_request',
  'discussion',
  'discussion_comment',
  'push',
  'fork',
  'member',
] as const;
export function renderGitHubManifest(publicUrl: string, connectionId: string, org: string) {
  const base = new URL(publicUrl);
  if (base.protocol !== 'https:')
    throw new GitHubAppError('GitHub App setup requires a public HTTPS URL');
  const desiredName = `Datum for ${org}`;
  // GitHub limits app names to 34 characters; preserve a readable prefix and
  // distinguish long organisation names that would otherwise truncate alike.
  const name =
    desiredName.length <= 34
      ? desiredName
      : `${textPrefix(desiredName, 27)}-${createHash('sha256').update(`${org}:${connectionId}`).digest('hex').slice(0, 6)}`;
  return {
    name,
    url: base.origin,
    hook_attributes: {
      url: new URL(`/webhooks/github/${encodeURIComponent(connectionId)}`, base).href,
    },
    redirect_url: new URL('/connect/github/manifest', base).href,
    public: false,
    default_permissions: GITHUB_APP_PERMISSIONS,
    default_events: GITHUB_APP_EVENTS,
  };
}
const Conversion = z.object({
  id: z.number().int().positive(),
  slug: z.string().regex(/^[a-zA-Z0-9-]+$/),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().min(1),
  pem: z.string().min(1),
});
const Installation = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string() }),
  permissions: z.record(z.string(), z.string()),
  suspended_at: z.string().nullable().optional(),
});
type Installation = z.infer<typeof Installation>;
/** GitHub answers 403 as well as 429 when it limits us, and says for how long. A 503 can too. */
function limitedSeconds({ status, headers }: Response): number | undefined {
  if (status !== 403 && status !== 429 && status !== 503) return undefined;
  const asked = connectorRetryAfterMs(headers.get('retry-after'), Date.now());
  if (asked !== null) return asked / 1000;
  if (status === 503) return undefined;
  if (headers.get('x-ratelimit-remaining') === '0') {
    const left = Number(headers.get('x-ratelimit-reset')) - Date.now() / 1000;
    if (Number.isFinite(left)) return Math.min(3600, Math.max(1, left));
  }
  return status === 429 ? 60 : undefined;
}
async function request(
  path: string,
  token: string | undefined,
  method: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new GitHubAppError(
      'GitHub App request could not be completed',
      undefined,
      true,
      refusedDestination(error),
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    const wait = limitedSeconds(response);
    throw new GitHubAppError(
      `GitHub App request failed (${response.status})`,
      response.status,
      false,
      wait === undefined ? {} : { retryAfterSeconds: wait },
    );
  }
  try {
    return await readJsonBounded(response);
  } catch (error) {
    throw new GitHubAppError(
      'GitHub returned unreadable app data',
      undefined,
      error instanceof ResponseBodyTimeoutError,
    );
  }
}
export async function convertGitHubManifest(code: string, fetcher: typeof fetch = policyFetch) {
  const parsed = Conversion.safeParse(
    await request(
      `/app-manifests/${encodeURIComponent(code)}/conversions`,
      undefined,
      'POST',
      fetcher,
    ),
  );
  if (!parsed.success)
    throw new GitHubAppError('GitHub returned an invalid app conversion response');
  const data = parsed.data;
  return {
    config: { slug: data.slug },
    credentials: {
      app_id: String(data.id),
      client_id: data.client_id,
      client_secret: data.client_secret,
      webhook_secret: data.webhook_secret,
      pem: data.pem,
    },
    human_url: `https://github.com/apps/${data.slug}/installations/new`,
  };
}
export function githubAppJwt(appId: string, pem: string, now = Date.now()): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iat: Math.floor(now / 1000) - 60,
      exp: Math.floor(now / 1000) + 540,
      iss: appId,
    }),
  ).toString('base64url');
  const input = `${header}.${payload}`;
  try {
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), pem).toString('base64url')}`;
  } catch {
    throw new GitHubAppError('GitHub App private key is invalid');
  }
}
const InstallationToken = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() });

export async function brokerGitHub(
  request: Record<string, unknown>,
  fetcher: typeof fetch = policyFetch,
  signal?: AbortSignal,
) {
  let denied = false;
  // Control answers 5xx for GitHub's outages as well as its own.
  let unavailable = false;
  let options: ErrorOptions & { retryAfterSeconds?: number } = {};
  let sent: Response | undefined;
  try {
    const response = await requestAppBroker(request, fetcher, signal);
    sent = response;
    if (response.ok) {
      const body = await readJsonBounded(response);
      // A successful HTTP response alone cannot authorise a connection grant.
      return request.op === 'github.connect' ? z.object({ ok: z.literal(true) }).parse(body) : body;
    }
    denied = response.status === 403;
    unavailable = response.status >= 500 || response.status === 408;
    const wait = denied ? undefined : limitedSeconds(response);
    if (wait !== undefined) options = { retryAfterSeconds: wait };
    void response.body?.cancel().catch(() => {});
  } catch (error) {
    signal?.throwIfAborted();
    // A rejected fetch or a broken body, rather than an answer of the wrong shape.
    unavailable = sent === undefined || error instanceof ResponseBodyTimeoutError;
    options = refusedDestination(error);
  }
  throw new GitHubAppError(
    denied
      ? 'Control refused GitHub App access. Check the installation and cell configuration.'
      : 'Control could not complete the GitHub App request. Try again later.',
    undefined,
    unavailable,
    options,
  );
}

export async function mintGitHubInstallationToken(
  installationId: number,
  jwt: string,
  fetcher: typeof fetch = policyFetch,
  signal?: AbortSignal,
) {
  const result = InstallationToken.safeParse(
    await request(
      `/app/installations/${installationId}/access_tokens`,
      jwt,
      'POST',
      fetcher,
      signal,
    ),
  );
  if (!result.success) throw new GitHubAppError('GitHub returned an invalid installation token');
  return result.data;
}

/** A signed historical installation event must not restore a deleted installation. */
export async function validateGitHubInstallation(
  credentials: Readonly<Record<string, string>>,
  org: string,
  installationId: number,
  fetcher: typeof fetch = policyFetch,
  signal?: AbortSignal,
): Promise<Installation> {
  if (!credentials.app_id || (!credentials.pem && credentials.app_owner !== 'instance'))
    throw new GitHubAppError('GitHub App credentials missing');
  const parsed = Installation.safeParse(
    credentials.pem
      ? await request(
          `/app/installations/${installationId}`,
          githubAppJwt(credentials.app_id, credentials.pem),
          'GET',
          fetcher,
          signal,
        )
      : await brokerGitHub(
          { op: 'github.verify', appId: credentials.app_id, installationId, org },
          fetcher,
          signal,
        ),
  );
  if (
    !parsed.success ||
    parsed.data.id !== installationId ||
    parsed.data.suspended_at ||
    parsed.data.account.login.toLowerCase() !== org.toLowerCase()
  )
    throw new GitHubAppError('GitHub installation is not active for this organisation');
  return parsed.data;
}
/** Cache partition includes connection, installation and key fingerprint. */
export function createGitHubAppAuth(options: { fetch?: typeof fetch; now?: () => number } = {}) {
  const fetcher = options.fetch ?? policyFetch;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { token: string; expires: number }>();
  /** The stored app, or the instance's own while this connection's grant holds. */
  const appCredentials = (ctx: ConnectorContext<GitHubConfig>) =>
    githubAppCredentials(ctx.credentials, ctx.connectionId, ctx.config.installation_id);
  const appToken = (ctx: ConnectorContext<GitHubConfig>) => {
    const credentials = appCredentials(ctx);
    if (!credentials.app_id || !credentials.pem)
      throw new GitHubAppError('GitHub App credentials missing');
    return githubAppJwt(credentials.app_id, credentials.pem, now());
  };
  const installation = async (
    ctx: ConnectorContext<GitHubConfig>,
    jwt: string,
  ): Promise<Installation> => {
    // A known installation is read directly: an instance app is installed in
    // every customer's organisation, so listing them all would be the wrong cost.
    if (ctx.config.installation_id) {
      const parsed = Installation.safeParse(
        await request(
          `/app/installations/${ctx.config.installation_id}`,
          jwt,
          'GET',
          fetcher,
          ctx.signal,
        ),
      );
      if (
        !parsed.success ||
        parsed.data.id !== ctx.config.installation_id ||
        parsed.data.account.login.toLowerCase() !== ctx.config.org.toLowerCase()
      )
        throw new GitHubAppError(`Install the GitHub App in ${ctx.config.org}, then verify again`);
      if (parsed.data.suspended_at)
        throw new GitHubAppError('GitHub App installation is suspended');
      return parsed.data;
    }
    // Allow up to 10,000 installations, but never trust full pages to terminate.
    const maxPages = 100;
    for (let page = 1; page <= maxPages; page++) {
      const parsed = z
        .array(Installation)
        .safeParse(
          await request(
            `/app/installations?per_page=100&page=${page}`,
            jwt,
            'GET',
            fetcher,
            ctx.signal,
          ),
        );
      if (!parsed.success) throw new GitHubAppError('GitHub returned invalid installations');
      const found = parsed.data.find(
        (row) =>
          row.account.login.toLowerCase() === ctx.config.org.toLowerCase() &&
          (!ctx.config.installation_id || row.id === ctx.config.installation_id),
      );
      if (found) {
        if (found.suspended_at) throw new GitHubAppError('GitHub App installation is suspended');
        return found;
      }
      if (parsed.data.length < 100) break;
    }
    throw new GitHubAppError(`Install the GitHub App in ${ctx.config.org}, then verify again`);
  };
  return {
    async verify(ctx: ConnectorContext<GitHubConfig>) {
      const credentials = appCredentials(ctx);
      const jwt =
        credentials.app_owner === 'instance' && !credentials.pem ? undefined : appToken(ctx);
      if (jwt) await request('/app', jwt, 'GET', fetcher, ctx.signal);
      const installed = jwt
        ? await installation(ctx, jwt)
        : await validateGitHubInstallation(
            credentials,
            ctx.config.org,
            ctx.config.installation_id as number,
            fetcher,
            ctx.signal,
          );
      const missing = Object.keys(GITHUB_APP_PERMISSIONS).filter(
        (key) => !['read', 'write', 'admin'].includes(installed.permissions[key] ?? ''),
      );
      let webhookDelivery: 'recent' | 'quiet' | 'failing' | 'unknown' = 'unknown';
      let lastWebhookDeliveryAt: string | null = null;
      if (jwt)
        try {
          const parsed = z
            .array(
              z.object({
                installation_id: z.number().nullable(),
                delivered_at: z.iso.datetime(),
                status_code: z.number().nullable(),
              }),
            )
            .safeParse(
              await request('/app/hook/deliveries?per_page=100', jwt, 'GET', fetcher, ctx.signal),
            );
          if (parsed.success) {
            const deliveries = parsed.data
              .filter((d) => d.installation_id === installed.id)
              .sort((a, b) => Date.parse(b.delivered_at) - Date.parse(a.delivered_at));
            const latest = deliveries[0];
            lastWebhookDeliveryAt = latest?.delivered_at ?? null;
            webhookDelivery =
              !latest || Date.parse(latest.delivered_at) < now() - 86_400_000
                ? 'quiet'
                : latest.status_code !== null &&
                    latest.status_code >= 200 &&
                    latest.status_code < 400
                  ? 'recent'
                  : 'failing';
          }
        } catch {
          /* An unavailable delivery probe does not invalidate working backfill access. */
        }
      return {
        ok: missing.length === 0,
        message: missing.length
          ? `GitHub App installation needs permissions: ${missing.join(', ')}`
          : `GitHub App installed in ${ctx.config.org}`,
        details: {
          auth: 'app',
          installationId: installed.id,
          permissions: installed.permissions,
          missingPermissions: missing,
          webhookDelivery,
          lastWebhookDeliveryAt,
        },
      };
    },
    async token(ctx: ConnectorContext<GitHubConfig>): Promise<string> {
      const credentials = appCredentials(ctx);
      if (!credentials.app_id && !credentials.pem) {
        if (!ctx.credentials.token)
          // A webhook-only source has nothing to backfill with. No retry changes that.
          throw new ConnectorSetupError(
            'GitHub token missing: set GITHUB_TOKEN or connect a GitHub App',
            true,
          );
        return ctx.credentials.token;
      }
      // A missing customer key must never match a brokered token on the same connection.
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            ctx.connectionId,
            ctx.config.org.toLowerCase(),
            ctx.config.installation_id,
            credentials.app_owner === 'instance',
            credentials.app_id,
            credentials.pem,
          ]),
        )
        .digest('hex');
      const prior = cache.get(key);
      if (prior && prior.expires > now() + 60_000) return prior.token;
      const issue = async () => {
        if (credentials.app_owner === 'instance' && !credentials.pem)
          return brokerGitHub(
            {
              op: 'github.token',
              appId: credentials.app_id,
              installationId: ctx.config.installation_id,
              org: ctx.config.org,
            },
            fetcher,
            ctx.signal,
          );
        const jwt = appToken(ctx);
        const installed = await installation(ctx, jwt);
        return mintGitHubInstallationToken(installed.id, jwt, fetcher, ctx.signal);
      };
      const result = InstallationToken.safeParse(await issue());
      if (!result.success || Date.parse(result.data.expires_at) <= now())
        throw new GitHubAppError('GitHub returned an invalid installation token');
      cache.set(key, { token: result.data.token, expires: Date.parse(result.data.expires_at) });
      while (cache.size > 256) {
        const oldest = cache.keys().next().value;
        if (oldest) cache.delete(oldest);
      }
      return result.data.token;
    },
  };
}
