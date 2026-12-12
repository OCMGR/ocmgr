/**
 * The authorization server behind the hosted MCP endpoint (ADR 0009).
 *
 * `apps/api` serves `/mcp/{workspace}` as an OAuth 2.1 *resource*; everything
 * that issues the token it checks lives here, because ADR 0012 says every
 * `better-auth` import in the repository is in this package.
 *
 * ## What the plugins do, and what is ours
 *
 * `@better-auth/mcp` is `@better-auth/oauth-provider` configured for MCP. It
 * owns the protocol: `/auth/oauth2/{authorize,token,register,userinfo,consent,
 * introspect,revoke}`, PKCE (S256, required), resource indicators (RFC 8707),
 * `iss` on the authorization response (RFC 9207), refresh-token rotation, the
 * RFC 8414 metadata document, and `WWW-Authenticate` challenges on the resource
 * side. `@better-auth/cimd` adds Client ID Metadata Documents — the MCP
 * 2026-07-28 SHOULD — and the `client_id_metadata_document_supported: true`
 * that advertises them. The JWT plugin mints the signing keys and serves
 * `/auth/jwks`, so a resource server verifies a token locally.
 *
 * Three things the plugins do not do, and this file does:
 *
 * 1. **One resource per workspace.** `mcp({resource})` takes a single canonical
 *    resource, and ocmgr has one per workspace — `https://<host>/mcp/<id>`
 *    — created as workspaces are, long after the process started. So the row
 *    the provider looks up is minted on demand by {@link ensureResourceFor},
 *    from a `before` hook on `/oauth2/authorize`.
 * 2. **Protected-resource metadata per workspace.** The plugin serves RFC 9728
 *    for its one resource. `apps/api` hand-rolls
 *    `/.well-known/oauth-protected-resource/mcp/{workspace}` from
 *    {@link protectedResourceMetadata}.
 * 3. **Scopes that cannot exceed a role.** The provider issues what the client
 *    asked for and the user accepted; {@link oauthScopesForRole} is what the
 *    consent page accepts *down to*, and the resource server intersects again
 *    against the live membership on every request.
 */
import { grants, isWorkspaceId, type OrganisationRole } from '@ocmgr/db';
import { DPOP_SIGNING_ALGORITHMS } from 'better-auth/oauth2';
import { scopesForRole } from './scopes.js';

/** The scopes that mean something to `/mcp/{workspace}`. */
export const MCP_SCOPES = ['read', 'write', 'admin'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/**
 * The scopes that are about the *person* rather than the graph.
 *
 * They pass through the consent page's role ceiling untouched: `offline_access`
 * is what earns a refresh token, and refusing it would mean an agent that has
 * to be reauthorised every hour. `openid`/`profile`/`email` make `/oauth2/
 * userinfo` answer, which is how a client shows whose account it is connected
 * as. RFC 9728 excludes all four from the resource's own `scopes_supported`,
 * because they are the authorization server's business and not the resource's.
 */
export const IDENTITY_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

/** Everything `/.well-known/oauth-authorization-server` advertises. */
export const AS_SCOPES = [...IDENTITY_SCOPES, ...MCP_SCOPES] as string[];

/**
 * What RFC 9728 protected-resource metadata advertises, which is deliberately
 * *not* every scope the authorization server knows about.
 *
 * MCP 2026-07-28's scope-selection strategy: "`scopes_supported` is intended to
 * represent the minimal set of scopes necessary for basic functionality", and a
 * client with no `scope` in the challenge is told to request all of it. So
 * listing `admin` here would have every connector open its consent page asking
 * every owner for the one scope that can undo a pinned merge — which is the
 * opposite of what the checkbox on that page is for. A client that wants
 * `admin` asks for it because a person told it to, and the resource server's
 * step-up challenge names `write` when a write tool needs it.
 */
export const RESOURCE_SCOPES = ['read', 'write'] as const;

/**
 * What a client that registers itself is given by default, before it has asked
 * for anything. The same minimum, and for the same reason: RFC 7591 lets a
 * registration request name its own scopes, and this is only the fallback for
 * one that does not.
 */
export const REGISTRATION_DEFAULT_SCOPES = [...IDENTITY_SCOPES, ...RESOURCE_SCOPES] as string[];

/**
 * What such a client may additionally *ask* for, having said so.
 *
 * `@better-auth/oauth-provider` treats the union of this and
 * {@link REGISTRATION_DEFAULT_SCOPES} as the capability ceiling for every
 * dynamically discovered or registered client, and refuses anything outside it
 * with `invalid_scope`. So `admin` has to be here or no MCP client could ever
 * reach the consent page's checkbox — and it has to be *here* rather than in
 * the baseline, so that a client which never mentioned `admin` does not carry
 * it. Neither list grants anything; see `oauthScopesForRole`.
 */
export const REGISTRATION_STEP_UP_SCOPES = ['admin'] as string[];

/**
 * Where a client's author is pointed for the human half of this: what the
 * scopes mean, what consent says, and how a community manager connects
 * Claude.ai. The public docs site rather than the instance, because a
 * self-hosted instance serves the SPA and the API and no documentation.
 */
export const MCP_DOCS = 'https://ocmgr.com/docs/agents/mcp';

/** The DPoP algorithms both halves advertise; see `protectedResourceMetadata`. */
export const DPOP_ALGORITHMS = [...DPOP_SIGNING_ALGORITHMS] as string[];

/** `https://host/` → `https://host`. A resource identifier has no trailing slash. */
export const trimSlash = (url: string): string => url.replace(/\/+$/, '');

/**
 * The RFC 8707 resource identifier for one workspace, and the URL an MCP client
 * is given to paste into Claude.ai. They are the same string on purpose: the
 * spec's canonical resource identifier *is* the server's URL, so there is
 * nothing for a person to get wrong and nothing for us to keep in step.
 */
export const mcpResource = (publicUrl: string, workspaceId: string): string =>
  `${trimSlash(publicUrl)}/mcp/${workspaceId}`;

/**
 * Is this a URL an OAuth 2.1 authorization server may live at?
 *
 * The MCP spec, RFC 9728 and `@better-auth/mcp` all say the same thing and the
 * plugin enforces it by throwing at construction: https, or plain http on
 * loopback for local development. This is the same rule, asked *first*, so that
 * a self-hoster who set `OCMGR_PUBLIC_URL=http://community.example` is
 * told what to change rather than handed a `TypeError` from a dependency at
 * boot. `doctor`'s `public_url_https` check asks it before anything starts.
 */
export function publicUrlProblem(publicUrl: string): string | null {
  const problem = publicUrlOriginProblem(publicUrl);
  if (problem !== null) return problem;
  const url = new URL(publicUrl);
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `OCMGR_PUBLIC_URL must be https for the agent authorization server (ADR 0009). Plain http is accepted only on localhost or a loopback address, for local development. Put a TLS terminator in front of the instance — \`deploy/docker-compose.yml\`'s \`tls\` profile is Caddy, and it needs a domain — and set OCMGR_PUBLIC_URL to the https URL a browser would use.`;
}

/** Structural boundary shared by OAuth and API-key-only HTTP deployments. */
export function publicUrlOriginProblem(publicUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return 'OCMGR_PUBLIC_URL is not a URL. Set it to the HTTP(S) origin people use to reach this instance.';
  }
  /*
   * An origin, with no path of its own.
   *
   * Everything the authorization server publishes is derived from this string,
   * and the two derivations disagree the moment it carries a path. A resource
   * identifier becomes `https://host/prefix/mcp/<id>`, whose RFC 9728 metadata
   * belongs at `/.well-known/oauth-protected-resource/prefix/mcp/<id>` — and
   * RFC 8414 §3.3 moves the authorization-server document to
   * `/.well-known/oauth-authorization-server/prefix` at the same time. Neither
   * is served, so discovery would 404 and every client would stop at the first
   * step with nothing in any log to say why. Refusing it at boot is a message;
   * accepting it is an instance that looks healthy and cannot be connected to.
   */
  // Check the original spelling too: URL.search/hash hide bare ?/# and the
  // parser removes whitespace, backslashes and dot segments. Appending an
  // endpoint to those original strings does not produce an origin's path.
  const hasControl = [...publicUrl].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (hasControl || !/^https?:\/\/[^\s\\/@?#]+\/?$/i.test(publicUrl)) {
    return 'OCMGR_PUBLIC_URL must be an HTTP(S) origin with no path, credentials, query or fragment. Use only the scheme, hostname and optional port, for example https://ocmgr.example.';
  }
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? null
    : 'OCMGR_PUBLIC_URL must use http:// or https://.';
}

/** `localhost`, `127.0.0.0/8`, `::1` — the hosts the plugin exempts. */
export function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  const octets = hostname.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.every((o) => /^\d+$/.test(o) && Number(o) <= 255)
  );
}

const SLUG = '[a-z0-9-]{1,40}';
const REGISTRATION_ID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
// Historical grants stay visible and revocable through workspace administration.
const GENERATION = '[1-9][0-9]{0,9}';
export const GATEWAY_GRANT_SEGMENT = `^${SLUG}(~${REGISTRATION_ID}([.]${GENERATION})?)?$`;
const gatewayGrantSegment = new RegExp(GATEWAY_GRANT_SEGMENT);
const registrationSegment = new RegExp(`^(${SLUG})~(${REGISTRATION_ID})(?:[.](${GENERATION}))?$`);

/**
 * Which workspace a `resource` parameter names, or null.
 *
 * Null covers three different mistakes and deliberately does not distinguish
 * them: another instance's URL, a path that is not `/mcp/<uuid>`, and a value
 * that is not a URL at all. The caller's answer to all three is the same
 * `invalid_target`.
 */
export function workspaceInResource(publicUrl: string, resource: string): string | null {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }
  let base: URL;
  try {
    base = new URL(publicUrl);
  } catch {
    return null;
  }
  if (url.origin !== base.origin) return null;
  const prefix = `${new URL(base).pathname.replace(/\/+$/, '')}/mcp/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const suffix = url.pathname.slice(prefix.length);
  const parts = suffix.split('/');
  if (
    parts.length !== 1 &&
    !(parts.length === 3 && parts[1] === 'gateway' && gatewayGrantSegment.test(parts[2] ?? ''))
  )
    return null;
  const id = parts[0] ?? '';
  return isWorkspaceId(id) ? id.toLowerCase() : null;
}

/** Canonical per-server resource; consent still derives its workspace from the path. */
export const gatewayResource = (
  publicUrl: string,
  workspaceId: string,
  slug: string,
  registrationId: string,
  generation = 0,
): string =>
  `${mcpResource(publicUrl, workspaceId)}/gateway/${slug}~${registrationId}${generation ? `.${generation}` : ''}`;

export function gatewayRegistrationInResource(publicUrl: string, resource: string) {
  const workspace = workspaceInResource(publicUrl, resource);
  if (!workspace) return null;
  const prefix = `${mcpResource(publicUrl, workspace)}/gateway/`;
  if (!resource.startsWith(prefix)) return null;
  const match = registrationSegment.exec(resource.slice(prefix.length));
  const generation = Number(match?.[3] ?? 0);
  if (
    generation > 2147483647 ||
    !match?.[1] ||
    !match[2] ||
    resource !== gatewayResource(publicUrl, workspace, match[1], match[2], generation)
  )
    return null;
  return { slug: match[1], id: match[2], generation };
}

export function gatewaySlugInResource(publicUrl: string, resource: string): string | null {
  return gatewayRegistrationInResource(publicUrl, resource)?.slug ?? null;
}

/** Every resource identifier in a `resource` parameter, however it was spelt. */
export const resourceValues = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(isString) : [];

const isString = (v: unknown): v is string => typeof v === 'string';

/**
 * The most a role may be granted over `/mcp/{workspace}`.
 *
 * The closure rather than the top of it — `owner` is `read write admin`, not
 * `admin` — because an OAuth scope check is literal string membership. The API
 * key path spells the same rule as an implication (`grants()` in
 * `@ocmgr/db`, where `admin` implies `write` implies `read`); a token that
 * carried only `admin` would satisfy that and fail the resource server's
 * `requiredScopes: ["read"]`, which is a difference nobody should have to know
 * about.
 *
 * A person who is not a member of the workspace gets nothing at all, which is
 * why this returns an array and not a scope.
 */
export function oauthScopesForRole(role: OrganisationRole | null): McpScope[] {
  return role !== 'owner' && role !== 'member' && role !== 'viewer'
    ? []
    : (['read', 'write', 'admin'] as const).filter((scope) => grants(scopesForRole(role), scope));
}

/**
 * Narrow what a client asked for to what this person may actually be given.
 *
 * Called by the consent page before it accepts, so the token really carries the
 * smaller set — `POST /auth/oauth2/consent` takes a `scope` that must be a
 * subset of the original request. Doing it here rather than only at the
 * resource server is what makes "this agent can read, and that is all" true of
 * the token itself, and legible in the connectors list months later.
 */
export function grantableScopes(requested: readonly string[], role: OrganisationRole | null) {
  const allowed = new Set<string>([...oauthScopesForRole(role), ...IDENTITY_SCOPES]);
  return requested.filter((scope) => allowed.has(scope));
}

/**
 * RFC 9728 protected-resource metadata for one workspace.
 *
 * Hand-rolled: `@better-auth/mcp` serves this document for the single
 * `resource` it was configured with, and a per-workspace resource is a document
 * per workspace at a path the plugin has never heard of. Everything in it comes
 * from the same constants the plugin is configured with, so the two cannot
 * drift.
 *
 * It answers for any syntactically valid workspace id, whether or not that
 * workspace exists. A 404 here would be an unauthenticated oracle for "does
 * this instance have a workspace with this id", and the document says nothing
 * that is not already true of every workspace on the instance. It is a pure
 * function of its arguments — no database read, no branch on existence — so it
 * is not an oracle in timing either.
 *
 * `scopes_supported` is {@link RESOURCE_SCOPES} rather than every scope: the
 * spec asks for the minimum, and `admin` is reached by asking, not by default.
 */
export function protectedResourceMetadata(input: {
  publicUrl: string;
  workspaceId: string;
}): Record<string, unknown> {
  return {
    resource: mcpResource(input.publicUrl, input.workspaceId),
    authorization_servers: [trimSlash(input.publicUrl)],
    scopes_supported: [...RESOURCE_SCOPES],
    bearer_methods_supported: ['header'],
    dpop_signing_alg_values_supported: DPOP_ALGORITHMS,
    resource_documentation: MCP_DOCS,
  };
}

/** Infer a desktop public client only from an entirely loopback redirect set.
 * Explicit web metadata and mixed/public destinations retain provider validation. */
export function defaultLoopbackApplicationType(body: Record<string, unknown>): void {
  if (body.application_type !== undefined || body.token_endpoint_auth_method !== 'none') return;
  const redirects = body.redirect_uris;
  if (!Array.isArray(redirects) || redirects.length === 0) return;
  const loopback = redirects.every((value) => {
    if (typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return (
        url.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        !url.username &&
        !url.password &&
        !url.hash
      );
    } catch {
      return false;
    }
  });
  if (loopback) body.application_type = 'native';
}
