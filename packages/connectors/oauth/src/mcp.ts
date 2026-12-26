import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  type OAuthClientMetadata,
  OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { egressFetch, policyFetch, readBytesBounded } from '@ocmgr/egress';
import { callbackUrl, endpoint, OAuthClientError } from './client.js';

export function mcpClientMetadata(
  publicUrl: string,
  purpose: 'enrichment' | 'gateway' = 'enrichment',
): OAuthClientMetadata & { client_id: string } {
  return {
    client_id: new URL(`/connect/${purpose}/client-metadata.json`, publicUrl).toString(),
    client_name: `Datum ${purpose}`,
    redirect_uris: [callbackUrl(publicUrl, purpose)],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}
/** SDK auth protocol glue. The caller supplies the existing vault and session-bound PKCE store. */
export function mcpOAuthProvider(options: {
  purpose?: 'enrichment' | 'gateway';
  tokenVersion?: string | undefined;
  url: string;
  mode: 'oauth2' | 'cimd';
  publicUrl: string;
  read(): Promise<Record<string, string>>;
  write(change: (credentials: Record<string, string>) => void): Promise<void>;
  saveVerifier(verifier: string): Promise<void>;
  verifier?: string;
  state?: string;
  authorization?: boolean;
  redirect?(url: URL): void;
}): OAuthClientProvider {
  const purpose = options.purpose ?? 'enrichment';
  let version = options.tokenVersion;
  const metadataUrl = new URL(
    `/connect/${purpose}/client-metadata.json`,
    options.publicUrl,
  ).toString();
  return {
    redirectUrl: callbackUrl(options.publicUrl, purpose),
    clientMetadata: mcpClientMetadata(options.publicUrl, purpose),
    ...(options.mode === 'cimd' ? { clientMetadataUrl: metadataUrl } : {}),
    ...(options.state ? { state: () => options.state as string } : {}),
    async clientInformation() {
      const c = await options.read();
      if (options.mode === 'cimd') {
        if (options.authorization && !options.verifier) return undefined;
        if (c.mcp_client_id && c.mcp_client_id !== metadataUrl)
          throw new OAuthClientError('config');
        return c.mcp_client_id ? { client_id: c.mcp_client_id } : undefined;
      }
      if (!c.clientId) throw new OAuthClientError('config');
      return {
        client_id: c.clientId,
        ...(c.clientSecret ? { client_secret: c.clientSecret } : {}),
      };
    },
    // No saveClientInformation: the SDK can select advertised CIMD without it,
    // but refuses DCR fallback. Pin CIMD's id when its authorization URL is emitted.
    async tokens() {
      const c = await options.read();
      version = c.mcp_tokens;
      if (options.authorization || !version) return undefined;
      try {
        return OAuthTokensSchema.parse(JSON.parse(version));
      } catch {
        throw new OAuthClientError('config');
      }
    },
    async saveTokens(tokens) {
      await options.write((c) => {
        if (c.mcp_tokens !== version) throw new OAuthClientError('provider');
        const old =
          !options.authorization && c.mcp_tokens
            ? OAuthTokensSchema.parse(JSON.parse(c.mcp_tokens))
            : undefined;
        c.mcp_public_url = options.publicUrl;
        // The server this grant is for: it must never be sent to another one.
        c.mcp_server_url = options.url;
        c.mcp_tokens = JSON.stringify({
          ...tokens,
          ...((tokens.refresh_token ?? old?.refresh_token)
            ? { refresh_token: tokens.refresh_token ?? old?.refresh_token }
            : {}),
        });
        version = c.mcp_tokens;
        c.mcp_expires_at = String(Date.now() + (tokens.expires_in ?? 3600) * 1000);
      });
    },
    async redirectToAuthorization(url) {
      endpoint(url.toString());
      if (!options.redirect) throw new OAuthClientError('invalid_grant');
      if (options.mode === 'cimd') {
        if (url.searchParams.get('client_id') !== metadataUrl) throw new OAuthClientError('config');
        await options.write((c) => {
          c.mcp_client_id = metadataUrl;
        });
      }
      options.redirect(url);
    },
    saveCodeVerifier: options.saveVerifier,
    async codeVerifier() {
      if (!options.verifier) throw new OAuthClientError('config');
      return options.verifier;
    },
    async validateResourceURL(server, resource) {
      if (String(server) !== options.url || (resource && resource !== options.url))
        throw new OAuthClientError('config');
      return new URL(options.url);
    },
  };
}
/** Metadata may name a separate HTTPS authorization server; redirects are never followed. */
export function mcpOAuthFetch(request?: typeof fetch): typeof fetch {
  const deadline = AbortSignal.timeout(30000);
  return async (input, init) => {
    endpoint(input instanceof Request ? input.url : String(input));
    const signal = AbortSignal.any([deadline, ...(init?.signal ? [init.signal] : [])]);
    // An injected transport is still subject to the operator's current policy.
    // Resolve on every request, including metadata-selected token endpoints.
    const response = await (request ? egressFetch(undefined, request) : policyFetch)(input, {
      ...init,
      redirect: 'error',
      signal,
    });
    if (!response.body) return response;
    try {
      // OAuth metadata and token responses are finite JSON. Bound their retained
      // allocation before the SDK's Response.json() reader sees any fragments.
      const bytes = await readBytesBounded(response, { maxBytes: 1024 * 1024, signal });
      return new Response(new Uint8Array(bytes), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch {
      throw new OAuthClientError('provider');
    }
  };
}
