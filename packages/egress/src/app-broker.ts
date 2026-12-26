import { createHmac, randomUUID } from 'node:crypto';
import { policyFetch } from './index.js';

type Env = Readonly<Record<string, string | undefined>>;

// Partial cell configuration must never select a local shared credential.
export function requiresAppBroker(env: Env = process.env) {
  return Boolean(
    env.OCMGR_CELL_SLUG ||
      env.OCMGR_POLAR_FORWARD_SECRET ||
      env.OCMGR_OAUTH_RELAY_URL ||
      env.OCMGR_HOSTED === '1',
  );
}

export function appBrokerConfigured(env: Env = process.env) {
  const origin = env.OCMGR_OAUTH_RELAY_URL ?? '';
  try {
    const url = new URL(origin);
    return (
      url.protocol === 'https:' &&
      (origin === url.origin || origin === `${url.origin}/`) &&
      (env.OCMGR_CELL_SLUG ?? '').length <= 63 &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(env.OCMGR_CELL_SLUG ?? '') &&
      /^[a-f0-9]{64}$/.test(env.OCMGR_POLAR_FORWARD_SECRET ?? '')
    );
  } catch {
    return false;
  }
}

/** Same envelope as signForward, with a dedicated direction and operation prefix.
 * Only the operator's relay origin can receive a signed request. */
export async function requestAppBroker(
  request: Record<string, unknown>,
  fetcher: typeof fetch = policyFetch,
  signal?: AbortSignal,
): Promise<Response> {
  if (!appBrokerConfigured()) throw new Error('Cell app broker is not configured.');
  const body = JSON.stringify({ cell: process.env.OCMGR_CELL_SLUG, request });
  const id = `app-broker:${randomUUID()}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', process.env.OCMGR_POLAR_FORWARD_SECRET as string)
    .update(`${timestamp}.${id}.${body}`)
    .digest('hex');
  // Hook recovery can spend a minute scanning delivery pages.
  const timeout = AbortSignal.timeout(request.op === 'github.redeliver' ? 65_000 : 30_000);
  return fetcher(new URL('/internal/app-broker', process.env.OCMGR_OAUTH_RELAY_URL), {
    method: 'POST',
    body,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'x-ocmgr-forward-signature': `t=${timestamp},v1=${digest}`,
    },
  });
}

/** Only the status is public. Neither the response nor a fetch error may escape with the token. */
export async function confirmAppInstallation(
  request:
    | { op: 'slack.connect'; appId: string; teamId: string; token: string }
    | { op: 'hubspot.connect'; appId: string; portalId: string; token: string },
  fetcher: typeof fetch = policyFetch,
): Promise<'ok' | 'claimed' | 'failed'> {
  try {
    const response = await requestAppBroker(request, fetcher);
    void response.body?.cancel().catch(() => {});
    return response.ok ? 'ok' : response.status === 409 ? 'claimed' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Refuse stale Fly secrets on both the web and worker processes before serving. */
export function cellAppProblem(env: Env) {
  if (!requiresAppBroker(env)) return;
  for (const key of ['OCMGR_GITHUB_APP_PRIVATE_KEY', 'OCMGR_DISCORD_APP_BOT_TOKEN']) {
    if (env[key])
      return {
        key,
        message: 'Remove this shared app secret from the cell and rotate it on control.',
      };
  }
  if ((env.OCMGR_GITHUB_APP_ID || env.OCMGR_DISCORD_APP_ID) && !appBrokerConfigured(env))
    return {
      key: 'OCMGR_OAUTH_RELAY_URL',
      message: 'Shared apps require an HTTPS relay, cell slug and per-cell forwarding secret.',
    };
}
