/**
 * An OAuth 2.1 client, written the way the MCP specification says one should
 * be, so that the tests exercise the flow rather than our idea of it.
 *
 * It knows nothing about ocmgr. Given an MCP URL it discovers everything
 * else exactly as Claude.ai does: 401 → `WWW-Authenticate` → RFC 9728
 * protected-resource metadata → `authorization_servers[0]` → RFC 8414
 * authorization-server metadata → authorize → token. If any of those documents
 * is missing a field the spec requires, this stops working, which is the point.
 *
 * The browser half is simulated with a cookie jar, because a magic-link session
 * is a cookie and the authorize endpoint is a redirect chain. Nothing here
 * parses HTML beyond finding the hidden field the consent form carries.
 */
import { createHash, randomBytes } from 'node:crypto';

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
  [key: string]: unknown;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  jwks_uri?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  grant_types_supported?: string[];
  response_types_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  client_id_metadata_document_supported?: boolean;
  [key: string]: unknown;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

/** RFC 7636 S256: a random verifier and the base64url SHA-256 of it. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

/** The `WWW-Authenticate` challenge, as `{scheme, params}`. */
export function parseChallenge(header: string | null): {
  scheme: string;
  params: Record<string, string>;
} {
  const value = header ?? '';
  const scheme = value.split(/\s+/, 1)[0] ?? '';
  const params: Record<string, string> = {};
  for (const [, key, quoted] of value.matchAll(/([a-z_]+)="((?:[^"\\]|\\.)*)"/g)) {
    params[key as string] = (quoted as string).replace(/\\(.)/g, '$1');
  }
  return { scheme, params };
}

export class OAuthClient {
  #cookies: string[] = [];
  clientId: string | null = null;
  clientSecret: string | null = null;

  constructor(
    readonly mcpUrl: string,
    readonly redirectUri: string,
  ) {}

  /** Adopt a browser session; every browser-facing step sends it. */
  useCookies(jar: string[]): void {
    this.#cookies = jar;
  }

  get cookieHeader(): string {
    return this.#cookies.join('; ');
  }

  /** Step 1: the unauthenticated call whose 401 says where to look. */
  async discover(): Promise<{
    challenge: Record<string, string>;
    resource: ProtectedResourceMetadata;
    server: AuthorizationServerMetadata;
  }> {
    const unauthorised = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    if (unauthorised.status !== 401) {
      throw new Error(`expected 401, got ${unauthorised.status}`);
    }
    const { params } = parseChallenge(unauthorised.headers.get('www-authenticate'));
    const metadataUrl = params.resource_metadata;
    if (metadataUrl === undefined) throw new Error('the challenge carried no resource_metadata');
    const resource = (await (await fetch(metadataUrl)).json()) as ProtectedResourceMetadata;
    const issuer = resource.authorization_servers?.[0];
    if (issuer === undefined) throw new Error('the resource names no authorization server');
    const server = (await (
      await fetch(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`)
    ).json()) as AuthorizationServerMetadata;
    return { challenge: params, resource, server };
  }

  /** RFC 7591 dynamic client registration, for a client with no CIMD document. */
  async register(
    server: AuthorizationServerMetadata,
    metadata: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const endpoint = server.registration_endpoint;
    if (endpoint === undefined) throw new Error('this server does not offer registration');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(metadata),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) throw new Error(`registration failed: ${JSON.stringify(body)}`);
    this.clientId = body.client_id as string;
    this.clientSecret = (body.client_secret as string | undefined) ?? null;
    return body;
  }

  /**
   * The browser half: authorize, land on the consent page, and press a button.
   *
   * Returns the `redirect_uri` the flow ends on, whether that carries a `code`
   * or an `error` — a denial is as much a result as a grant.
   */
  async authorize(
    server: AuthorizationServerMetadata,
    input: {
      /** The resource, or several — RFC 8707 allows a client to name more. */
      resource: string | string[];
      scope: string;
      challenge: string;
      state?: string;
      decision?: 'allow' | 'deny';
      /**
       * Tick the consent page's `admin` checkbox. Off is the default, which is
       * the whole point of it: an owner has to reach for `admin` deliberately.
       * `'forge'` sends the field whether or not the page offered it, which is
       * what a member trying to widen their own grant would do.
       */
      grantAdmin?: boolean | 'forge';
    },
  ): Promise<{ url: URL; consentPage: string | null; status: number }> {
    if (this.clientId === null) throw new Error('no client id');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      scope: input.scope,
      state: input.state ?? randomBytes(8).toString('hex'),
      code_challenge: input.challenge,
      code_challenge_method: 'S256',
    });
    for (const resource of Array.isArray(input.resource) ? input.resource : [input.resource]) {
      query.append('resource', resource);
    }
    const started = await fetch(`${server.authorization_endpoint}?${query}`, {
      redirect: 'manual',
      headers: { ...BROWSER_HEADERS, cookie: this.cookieHeader },
    });
    const location = await redirectTarget(started);
    if (location === null) {
      return {
        url: new URL(started.url),
        consentPage: await started.text(),
        status: started.status,
      };
    }
    const next = new URL(location, this.mcpUrl);
    // Redirected straight back to the client: consent was already on file.
    if (next.origin + next.pathname === this.redirectUri) {
      return { url: next, consentPage: null, status: started.status };
    }

    const page = await fetch(next, { headers: { ...BROWSER_HEADERS, cookie: this.cookieHeader } });
    const consentPage = await page.text();
    const oauthQuery = /name="oauth_query" value="([^"]*)"/.exec(consentPage)?.[1];
    if (oauthQuery === undefined) {
      return { url: next, consentPage, status: page.status };
    }
    const form = new URLSearchParams({
      oauth_query: decodeEntities(oauthQuery),
      csrf: /name="csrf" value="([^"]*)"/.exec(consentPage)?.[1] ?? '',
      decision: input.decision ?? 'allow',
    });
    /*
     * `forge` posts the field regardless; `true` posts it only when the page
     * actually rendered the checkbox, which is what a browser would do.
     */
    if (
      input.grantAdmin === 'forge' ||
      (input.grantAdmin === true && consentPage.includes('name="grant_admin"'))
    ) {
      form.set('grant_admin', 'yes');
    }
    const decided = await fetch(next.origin + next.pathname, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...BROWSER_HEADERS,
        'content-type': 'application/x-www-form-urlencoded',
        cookie: this.cookieHeader,
        origin: next.origin,
      },
      body: form.toString(),
    });
    const landed = await redirectTarget(decided);
    if (landed === null) {
      return { url: next, consentPage: await decided.text(), status: decided.status };
    }
    return { url: new URL(landed), consentPage, status: decided.status };
  }

  /** Exchange a code, or a refresh token, for tokens. */
  async token(
    server: AuthorizationServerMetadata,
    body: Record<string, string>,
  ): Promise<{ status: number; body: TokenResponse & { error?: string } }> {
    if (this.clientId === null) throw new Error('no client id');
    const form = new URLSearchParams({ client_id: this.clientId, ...body });
    if (this.clientSecret !== null) form.set('client_secret', this.clientSecret);
    const response = await fetch(server.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    return {
      status: response.status,
      body: (await response.json()) as TokenResponse & { error?: string },
    };
  }
}

/** One JSON-RPC call against an MCP endpoint with whatever credential. */
export async function callMcp(
  url: string,
  token: string | null,
  message: Record<string, unknown>,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, headers: response.headers, body };
}

/**
 * What a browser sends when it navigates, which is what the authorize endpoint
 * is looking at when it decides between a 302 and a JSON `{redirect, url}`.
 * Sending them is not a trick: the flow really does happen in a browser, and a
 * client that omitted them would be testing the API-client path instead.
 */
const BROWSER_HEADERS: Record<string, string> = {
  accept: 'text/html,application/xhtml+xml',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-site': 'cross-site',
};

/**
 * Where a response says to go next, whether it says it as a `Location` header
 * or as the `{redirect: true, url}` body Better Auth answers a non-navigation
 * with. Both are the same instruction and a client has to follow either.
 */
async function redirectTarget(response: Response): Promise<string | null> {
  const header = response.headers.get('location');
  if (header !== null) return header;
  if (!(response.headers.get('content-type') ?? '').includes('json')) return null;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { redirect?: boolean; url?: string; redirect_uri?: string } | null;
  return body?.url ?? body?.redirect_uri ?? null;
}

/** The four entities the consent page escapes. Enough for a hidden field. */
const decodeEntities = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
