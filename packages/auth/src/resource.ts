/**
 * The resource-server half of ADR 0009: verifying a token that `/mcp/{workspace}`
 * was handed.
 *
 * `apps/api` owns the route; this owns the cryptography and the RFC 6750/9728
 * challenges, because both come out of `@better-auth/mcp` and every Better Auth
 * import in the repository lives in this package (ADR 0012).
 *
 * Verification is local. The token is a JWT signed by this instance's own
 * authorization server, so the check is a signature against the JWKS, an
 * `iss` that must be our issuer, an `aud` that must contain *this workspace's*
 * resource identifier (RFC 8707 — a token for one workspace is not a token for
 * another), and an expiry. No round trip to introspection, no database read,
 * and no shared secret between the two halves.
 *
 * DPoP comes free and is not optional to get right: `@better-auth/oauth-provider`
 * issues sender-constrained tokens whenever a client asks for them, so the
 * resource server has to check the proof or a DPoP-bound token would be
 * accepted as a bearer token by anybody who copied it. The replay store is the
 * same single-use reservation primitive `auth_verification` already provides,
 * which is what makes anti-replay hold across more than one process.
 */
import { createMcpProtectedRequestHandler } from '@better-auth/mcp';
import { createInsufficientScopeError } from 'better-auth/oauth2';
import type { OcmgrAuth } from './config.js';
import { DPOP_ALGORITHMS, MCP_SCOPES } from './mcp.js';

/** The claims a verified access token carries. `sub`, `aud`, `scope`, `client_id`. */
export type AccessTokenClaims = Record<string, unknown>;

export interface McpGuard {
  /**
   * Wrap a handler so it runs only for a token bound to `resource`.
   *
   * Anything else is answered for you: no token or a bad one is a 401 carrying
   * `WWW-Authenticate: Bearer resource_metadata="…", scope="read write"`, which is
   * the whole of how an MCP client discovers where to authorise; a handler that
   * throws {@link insufficientScope} becomes a 403 naming the scope it needed.
   */
  protect(
    resource: string,
    handler: (request: Request, claims: AccessTokenClaims) => Promise<Response>,
  ): (request: Request) => Promise<Response>;
}

/**
 * The scopes an unauthenticated caller is told to ask for: `read` and `write`.
 *
 * Claude.ai requests exactly the challenged scopes and does not step up after
 * `insufficient_scope`. Challenging with `read` alone would prevent its
 * connectors from writing, including gateway `tools/call`, which needs `write`.
 * The consent page caps the grant at the person's role, so a viewer is given
 * `read` only. `admin` stays out of the challenge and behind its own checkbox.
 */
const CHALLENGE_SCOPES = [MCP_SCOPES[0], MCP_SCOPES[1]];

/**
 * The only signature algorithm this resource server will accept.
 *
 * `EdDSA`, because that is what the JWT plugin's key pair is
 * (`jwt({ jwt: { issuer } })` in `config.ts` takes the default) and therefore
 * the only thing the authorization server ever signs an access token with. If
 * that ever changes the whole OAuth suite goes red on the first token, which is
 * the failure mode to want.
 *
 * Passing it at all is defence in depth rather than a live hole. `jose` refuses
 * `alg: none` outright and will not use an OKP public key as an HMAC secret, so
 * neither of the classic confusions works against the current key set. But
 * `@better-auth/oauth-provider` does contain an HS256 signing path — its
 * `disableJwtPlugin` id-token branch signs with the *client's own secret* — and
 * "no key in the JWKS happens to match" is a weaker reason to be safe than "the
 * verifier was told which algorithm to expect". RFC 8725 §3.1 is the general
 * form of the argument.
 */
const TOKEN_ALGORITHMS = ['EdDSA'];

export function createMcpGuard(auth: OcmgrAuth): McpGuard {
  // One store for the process, resolved once. It is a thin wrapper over the
  // auth context's reservation primitive, and building it needs an await.
  let store: Promise<unknown> | undefined;
  const replayStore = () => {
    store ??= auth.oauth.dpopReplayStore();
    return store;
  };

  return {
    protect(resource, handler) {
      return async (request: Request): Promise<Response> => {
        const guarded = createMcpProtectedRequestHandler(
          {
            issuer: auth.oauth.issuer,
            audience: resource,
            jwksUrl: auth.oauth.jwksUrl,
            jwtVerifyOptions: { algorithms: TOKEN_ALGORITHMS },
            challengeScopes: CHALLENGE_SCOPES,
            dpop: {
              signingAlgorithms: DPOP_ALGORITHMS,
              replayStore: (await replayStore()) as never,
            },
          },
          handler,
        );
        return guarded(request);
      };
    },
  };
}

/**
 * "This tool needs `write`, and your token has `read`."
 *
 * Thrown from inside a protected handler, where `@better-auth/mcp` turns it
 * into RFC 6750's `insufficient_scope`: a 403 whose `WWW-Authenticate` names
 * the missing scope, so a client can re-run authorization asking for it instead
 * of showing somebody a tool error they cannot act on.
 *
 * Deliberately *not* what a non-member gets. Re-authorizing cannot make
 * somebody a member of a workspace, and a challenge that sent them round the
 * consent flow again would be a loop with a friendly face on it.
 */
export const insufficientScope = (scope: string): Error =>
  createInsufficientScopeError([scope], `this tool needs the ${scope} scope`) as unknown as Error;
