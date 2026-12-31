import { createHash, randomBytes } from 'node:crypto';
import {
  connectorCallbackPath,
  connectorRetryAfterMs,
  OAUTH_FAILURES,
  type OAuth2Auth,
  providerUnavailable,
  SalesforceInstanceUrl,
} from '@ocmgr/core';
import { policyFetch, readJsonBounded, refusedDestination } from '@ocmgr/egress';
import { z } from 'zod';
import { ZOOM_OAUTH_HINTS, type ZoomOAuthHint, zoomOAuthHint } from './zoom-errors.js';
export class OAuthClientError extends Error {
  /** `busy`, or the provider limits our requests: every path that defers a wait defers this. */
  declare readonly retryAfterSeconds?: number;
  constructor(
    readonly reason: 'invalid_grant' | 'provider' | 'config' | 'refresh_required' | 'busy',
    readonly zoomHint?: ZoomOAuthHint,
    /** `provider` only: it did not answer, or cannot serve now. A refusal is not that. */
    readonly unavailable = false,
    options?: ErrorOptions & { retryAfterSeconds?: number },
  ) {
    super(zoomHint ? ZOOM_OAUTH_HINTS[zoomHint] : OAUTH_FAILURES[reason], options);
    this.name = 'OAuthClientError';
    if (reason === 'busy') this.retryAfterSeconds = 30 + Math.floor(Math.random() * 31);
    else if (options?.retryAfterSeconds !== undefined)
      this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * No refresh was attempted: nothing about the source, the grant or the connection
 * is known, so nothing may be recorded against them. Connectors and the engine wrap
 * what they catch, so walk the causes.
 */
export function isOAuthBusyError(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++)
    if (e instanceof OAuthClientError && e.reason === 'busy') return true;
  return false;
}
export const pkceChallenge = (v: string): string =>
  createHash('sha256').update(v).digest('base64url');
export const newVerifier = (): string => randomBytes(32).toString('base64url');
export const newState = newVerifier;
export const hashState = (v: string): string => createHash('sha256').update(v).digest('hex');
export function endpoint(
  template: string,
  config: Record<string, unknown> = {},
  params: OAuth2Auth['endpointParams'] = {},
): URL {
  const bounded = template.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_m, key: string) => {
    const declared = params[key];
    const value = config[key] === undefined ? declared?.default : config[key];
    if (!declared || typeof value !== 'string' || !declared.values.includes(value))
      throw new OAuthClientError('config');
    return encodeURIComponent(value);
  });
  const rendered = bounded.replace(/\{config\.([a-zA-Z][a-zA-Z0-9_]*)\}/g, (_m, key: string) => {
    const v = config[key];
    if (typeof v !== 'string' || !v) throw new OAuthClientError('config');
    return v;
  });
  let url: URL;
  try {
    url = new URL(rendered);
  } catch {
    throw new OAuthClientError('config');
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw new OAuthClientError('config');
  return url;
}
export function callbackUrl(publicUrl: string, kind: string): string {
  return new URL(connectorCallbackPath(kind), endpoint(publicUrl)).toString();
}
/** Both legs must use the same registered callback for an instance app. */
export function oauthReturnUrl(
  publicUrl: string,
  kind: string,
  instanceApp: boolean,
  relayOrigin?: string,
): string {
  return callbackUrl(instanceApp && relayOrigin ? relayOrigin : publicUrl, kind);
}
export function authorizationUrl(
  auth: OAuth2Auth,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    verifier?: string;
    config?: Record<string, unknown>;
  },
): string {
  const url = endpoint(auth.authorizeUrl, input.config, auth.endpointParams);
  for (const [k, v] of Object.entries(auth.extraAuthorizeParams ?? {})) url.searchParams.set(k, v);
  for (const [k, v] of Object.entries({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: auth.scopes.join(' '),
    state: input.state,
  }))
    url.searchParams.set(k, v);
  url.searchParams.delete('code_challenge');
  url.searchParams.delete('code_challenge_method');
  if (auth.pkce === 'S256') {
    if (!input.verifier) throw new OAuthClientError('config');
    url.searchParams.set('code_challenge', pkceChallenge(input.verifier));
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}
const TokenResponse = z.object({
  access_token: z.string().min(1),
  instance_url: z.unknown().optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.coerce.number().finite().nonnegative().max(31_536_000_000).optional(),
  scope: z.string().optional(),
  /*
   * HubSpot's spelling: an array, and the only record of which *optional*
   * scopes the person granted. Without it the stored grant would fall back
   * to the requested required scopes and could not say whether a sink's
   * write scopes were granted.
   */
  scopes: z.array(z.string().min(1)).max(512).optional(),
  token_type: z.string().min(1).optional(),
});
/**
 * Provider error codes that mean *this grant is dead* rather than *this request
 * failed*, so the connection is marked `needs_reauth` and a person is asked to
 * reconnect instead of the same refresh being retried until somebody notices.
 *
 * `invalid_grant` is RFC 6749's word for it and the only one a strict provider
 * sends. The rest are Slack's: `oauth.v2.access` answers **HTTP 200** with
 * `{ok: false, error: 'invalid_refresh_token'}`, so without this a revoked
 * rotating bot token is a `provider` error forever — the connection stays
 * `active`, Settings never offers Reconnect, and every ingest, routing
 * delivery and webhook 502s with nothing saying what to do about it.
 */
const DEAD_GRANT = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'invalid_auth',
]);
/** The whole of a token request: DNS, connect, headers and body. */
export const TOKEN_REQUEST_TIMEOUT_MS = 15_000;
export interface OAuthRequestOptions {
  fetch?: typeof fetch;
  now?: () => number;
  config?: Record<string, unknown>;
  /** Refresh only if the locked credential is still the token the provider rejected. */
  rejectedAccessToken?: string;
  /**
   * Sees the provider's parsed token response — the one bounded read — before
   * it is validated, for provider fields the grant does not keep (Slack's
   * `team` and `bot_user_id`). A caller that read the body itself would read
   * it a second time, unbounded.
   */
  onPayload?: (raw: unknown) => void;
}
function formEncode(v: string): string {
  return new URLSearchParams({ v }).toString().slice(2);
}
export async function requestTokens(
  auth: OAuth2Auth,
  credentials: Readonly<Record<string, string>>,
  grant: Record<string, string>,
  options: OAuthRequestOptions = {},
): Promise<Record<string, string>> {
  const { clientId, clientSecret } = credentials;
  if (!clientId || (auth.tokenAuth !== 'none' && !clientSecret))
    throw new OAuthClientError('config');
  const url = endpoint(auth.tokenUrl, options.config, auth.endpointParams);
  const body = new URLSearchParams(grant);
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (auth.tokenAuth === 'none' || auth.tokenAuth === 'basic-client-id') {
    body.set('client_id', clientId);
    body.delete('client_secret');
  }
  if (auth.tokenAuth !== 'body' && auth.tokenAuth !== 'none')
    headers.authorization =
      'Basic ' +
      Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret ?? '')}`).toString('base64');
  // Zoom's confidential PKCE flow requires both the Basic header and body
  // credentials. Keep the exception explicit; refresh remains Basic-only.
  // https://developers.zoom.us/blog/public-pkce/#confidential-client-pkce-with-client-secret
  if (
    auth.tokenAuth === 'body' ||
    (auth.tokenAuth === 'basic-pkce-body' &&
      auth.pkce === 'S256' &&
      grant.grant_type === 'authorization_code')
  ) {
    body.set('client_id', clientId);
    body.set('client_secret', clientSecret ?? '');
  }
  // One deadline for the whole exchange. A refresh holds a pooled connection
  // across it, so the body has no longer than the headers had.
  const signal = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await (options.fetch ?? policyFetch)(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw new OAuthClientError('provider', undefined, true, refusedDestination(error));
  }
  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    const wait = connectorRetryAfterMs(response.headers.get('retry-after'), Date.now()) ?? 60_000;
    throw new OAuthClientError('provider', undefined, false, { retryAfterSeconds: wait / 1000 });
  }
  const down = response.status >= 500 || response.status === 408;
  const asked = down
    ? connectorRetryAfterMs(response.headers.get('retry-after'), Date.now())
    : null;
  const wait = asked === null ? {} : { retryAfterSeconds: asked / 1000 };
  let raw: unknown;
  try {
    raw = await readJsonBounded(response, { signal });
  } catch (error) {
    throw new OAuthClientError('provider', undefined, down || providerUnavailable(error), wait);
  }
  options.onPayload?.(raw);
  const error = typeof raw === 'object' && raw !== null && 'error' in raw ? raw.error : undefined;
  if (typeof error === 'string' && DEAD_GRANT.has(error))
    throw new OAuthClientError('invalid_grant', zoomOAuthHint(url, raw));
  if (!response.ok || error !== undefined)
    throw new OAuthClientError('provider', zoomOAuthHint(url, raw), down, wait);
  const parsed = TokenResponse.safeParse(raw);
  if (!parsed.success) throw new OAuthClientError('provider');
  const token = parsed.data;
  const scope =
    token.scope ??
    token.scopes?.join(' ') ??
    (grant.grant_type === 'refresh_token' ? credentials.scope : auth.scopes.join(' '));
  const expires =
    token.expires_in === undefined
      ? undefined
      : new Date((options.now?.() ?? Date.now()) + token.expires_in * 1000);
  if (expires && !Number.isFinite(expires.getTime())) throw new OAuthClientError('provider');
  let instanceUrl: string | undefined;
  if (url.hostname === 'login.salesforce.com' || url.hostname === 'test.salesforce.com') {
    const parsedInstance = SalesforceInstanceUrl.safeParse(
      token.instance_url ?? credentials.instance_url,
    );
    if (!parsedInstance.success) throw new OAuthClientError('provider');
    instanceUrl = parsedInstance.data;
  }
  return {
    ...(instanceUrl === undefined ? {} : { instance_url: instanceUrl }),
    access_token: token.access_token,
    ...(token.refresh_token === undefined ? {} : { refresh_token: token.refresh_token }),
    ...(expires === undefined ? {} : { expires_at: expires.toISOString() }),
    ...(scope ? { scope } : {}),
    token_type: token.token_type ?? 'Bearer',
  };
}
export function exchangeCode(
  auth: OAuth2Auth,
  credentials: Readonly<Record<string, string>>,
  input: { code: string; redirectUri: string; verifier?: string },
  options?: OAuthRequestOptions,
): Promise<Record<string, string>> {
  if (auth.pkce === 'S256' && !input.verifier) throw new OAuthClientError('config');
  return requestTokens(
    auth,
    credentials,
    {
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      ...(auth.pkce === 'S256' ? { code_verifier: input.verifier as string } : {}),
    },
    options,
  );
}
export interface TokenStore<Tx extends object> {
  /**
   * Serializes one grant through commit. Whatever it holds across the provider call
   * is held across HTTP, so it must be something no other work waits for. `write`
   * runs with the old refresh token already spent: it has to outlast any lock it
   * waits for, and to keep what other writers changed meanwhile.
   */
  lock(tx: Tx, id: string): Promise<void>;
  read(tx: Tx, id: string): Promise<Record<string, string>>;
  write(tx: Tx, id: string, credentials: Record<string, string>): Promise<void>;
  needsReauth(tx: Tx, id: string): Promise<void>;
}
/** The token a record can still be used with, or undefined when it needs a refresh. */
export function usableAccessToken(
  current: Readonly<Record<string, string>>,
  options: Pick<OAuthRequestOptions, 'now' | 'rejectedAccessToken'> = {},
): string | undefined {
  const expires = current.expires_at === undefined ? Infinity : Date.parse(current.expires_at);
  return current.access_token &&
    current.access_token !== options.rejectedAccessToken &&
    expires > (options.now?.() ?? Date.now()) + 60_000
    ? current.access_token
    : undefined;
}
/** Null means reauth: commit the caller's transaction before reporting failure. */
export function createTokenClient<Tx extends object>(store: TokenStore<Tx>) {
  const pending = new WeakMap<Tx, Map<string, Promise<string | null>>>();
  async function resolve(
    tx: Tx,
    id: string,
    auth: OAuth2Auth,
    options: OAuthRequestOptions,
  ): Promise<string | null> {
    await store.lock(tx, id);
    const current = await store.read(tx, id);
    const usable = usableAccessToken(current, options);
    if (usable) return usable;
    if (auth.refresh !== 'standard' || !current.refresh_token) {
      await store.needsReauth(tx, id);
      return null;
    }
    try {
      const tokens = await requestTokens(
        auth,
        current,
        { grant_type: 'refresh_token', refresh_token: current.refresh_token },
        options,
      );
      const next = { ...current, ...tokens };
      if (tokens.expires_at === undefined) delete next.expires_at;
      if (tokens.scope === undefined) delete next.scope;
      await store.write(tx, id, next);
      return tokens.access_token ?? null;
    } catch (error) {
      if (error instanceof OAuthClientError && error.reason === 'invalid_grant') {
        await store.needsReauth(tx, id);
        return null;
      }
      throw error;
    }
  }
  return {
    tokenFor(
      tx: Tx,
      id: string,
      auth: OAuth2Auth,
      options: OAuthRequestOptions = {},
    ): Promise<string | null> {
      const active = pending.get(tx) ?? new Map<string, Promise<string | null>>();
      pending.set(tx, active);
      const pendingKey = JSON.stringify([id, options.rejectedAccessToken ?? null]);
      const existing = active.get(pendingKey);
      if (existing) return existing;
      const work = resolve(tx, id, auth, options).finally(() => active.delete(pendingKey));
      active.set(pendingKey, work);
      return work;
    },
  };
}
