/**
 * `/.well-known/*` — where an MCP client looks first.
 *
 * Two documents, and the reason they are mounted here rather than left to
 * Better Auth is the same for both: the handler is mounted at `/auth`, and RFC
 * 8414 puts the authorization server's metadata at the *root* of its issuer.
 *
 * The issuer is `OCMGR_PUBLIC_URL` with no path (see `packages/auth`'s
 * `jwt({ jwt: { issuer } })`), so RFC 8414 §3.3 says the document lives at
 * `https://<host>/.well-known/oauth-authorization-server` and that the `issuer`
 * inside it must equal the identifier whose well-known URI was fetched. Serving
 * it under `/auth` as well would be a second document at an address whose
 * issuer does not match, which a strict client rejects.
 *
 * The documents themselves are the plugin's, built by `@better-auth/oauth-provider`
 * from the options `packages/auth` configured. Requests are forwarded whole: the
 * provider answers them from an `onRequest` hook that reads the raw pathname
 * before Better Auth strips the base path, so handing it the caller's own
 * `Request` gets the document, its `Cache-Control` and its content type without
 * this file knowing what is in any of them.
 *
 * "The caller's own `Request`" is forwarded with one header rewritten, and the
 * exception matters (ADR 0024): Better Auth resolves the address for its rate
 * limiting from `x-ocmgr-client-ip` and from nothing else, on the
 * understanding that this process is the only thing that ever writes it. These
 * two routes are the only other place a caller's `Request` reaches the library,
 * so `withClientIp` runs here too — without it, a caller could set that header
 * and pick its own bucket.
 *
 * The third document — RFC 9728 protected-resource metadata — is per workspace
 * and lives in `mcp.ts`, beside the resource it describes.
 */
import type { OcmgrAuth } from '@ocmgr/auth';
import type { Hono } from 'hono';
import { withClientIp } from './auth-mount.js';
import type { ApiEnv } from './principal.js';
import { clientIp } from './trusted-proxy.js';

/** The paths this mounts. `static.ts` reserves the prefix; this fills it in. */
export const AS_METADATA_PATH = '/.well-known/oauth-authorization-server';
export const OIDC_METADATA_PATH = '/.well-known/openid-configuration';

export function mountWellKnown(app: Hono<ApiEnv>, options: { auth: OcmgrAuth }): void {
  const { auth } = options;

  /**
   * RFC 8414. Unauthenticated and cacheable, because it is the first thing a
   * client that has never seen this instance fetches, and it says nothing that
   * is not meant to be public: the endpoints, the scopes, `S256` as the only
   * code challenge method, `authorization_response_iss_parameter_supported`,
   * and `client_id_metadata_document_supported` from the CIMD plugin.
   */
  app.on(['GET', 'HEAD'], AS_METADATA_PATH, (c) =>
    auth.oauth.authorizationServerMetadata(withClientIp(c.req.raw, clientIp(c))),
  );

  /**
   * The OIDC spelling of the same document. Served because `openid` is one of
   * the advertised scopes — a client that asks it can call `/auth/oauth2/
   * userinfo` and find out whose account it is connected as — and because a
   * client that looks only here should not conclude the instance has no
   * authorization server.
   */
  app.on(['GET', 'HEAD'], OIDC_METADATA_PATH, (c) =>
    auth.oauth.openIdConfiguration(withClientIp(c.req.raw, clientIp(c))),
  );
}
