/**
 * One principal resolver for every authenticated route.
 *
 * All three credentials are `Principal`s of this shape, so a
 * route never asks how the caller proved themselves:
 *
 *   `Authorization: Bearer ocmgr_live_<id>_<secret>`  a script, scoped by the key
 *   a session cookie                               a person, scoped by their
 *                                                  role in the active workspace
 *   an OAuth access token (ADR 0009)               an agent acting as a person,
 *                                                  scoped by `aud` ∩ that
 *                                                  person's role
 *
 * The third is resolved in `mcp.ts` rather than in `authenticate` below,
 * because the verification that produces it is also what produces the RFC 9728
 * challenge a client needs when it fails — and that challenge is meaningless on
 * `/v1`, which has no protected-resource metadata. What the two share is the
 * `Principal` and everything downstream of it: `requireScope`, `actorFor`,
 * `db.tenant`, so downstream authorisation does not depend on the transport.
 *
 * After resolution, two things always happen and neither is optional: the
 * request is rate-limited — per key, or per person — and every handler runs
 * inside `db.tenant(workspaceId)`. A route that reaches the database any other
 * way is a bug, and `requireScope` is what stands between "authenticated" and
 * "allowed".
 */
import type { OcmgrAuth } from '@ocmgr/auth';
import { resolveSession, scopesForRole } from '@ocmgr/auth';
import {
  type ApiScope,
  grants,
  needsWorkspaceFactor,
  type OrganisationRole,
  resolveApiKey,
  type TenantDb,
  touchApiKey,
} from '@ocmgr/db';
import { withEventActor } from '@ocmgr/events';
import type { MiddlewareHandler } from 'hono';
import { ApiError, forbidden, unauthenticated } from './errors.js';
import {
  anonymousBucket,
  IMAGE_RATE_LIMIT,
  imageRequestBucket,
  RateLimiter,
  type RateLimitVerdict,
  rateLimitHeaders,
} from './rate-limit.js';
import { clientIp } from './trusted-proxy.js';
import { requireExpectedSession } from './workspace-precondition.js';

export { scopesForRole } from '@ocmgr/auth';

/** A script or an integration, holding `ocmgr_live_…`. */
export interface ApiKeyPrincipal {
  kind: 'api_key';
  purpose: 'agent' | 'integration';
  workspaceId: string;
  /** Scopes as granted; `grants()` applies the widening rules. */
  scopes: string[];
  /** The key's id — what an audit row and a log line name. */
  keyId: string;
  /** The key's human name, for logs. Never the token. */
  keyName: string;
}

/**
 * A person, in a browser, with a session cookie.
 *
 * Scopes derive from membership: owner gets admin, member read/write,
 * viewer read. The live role is resolved on every request.
 */
export interface SessionPrincipalContext {
  sessionId?: string;
  kind: 'session';
  workspaceId: string;
  scopes: string[];
  userId: string;
  email: string;
  /** The name on the account; empty when the person never gave one. */
  name: string;
  role: OrganisationRole;
}

/**
 * An agent, holding an OAuth access token minted for one workspace (ADR 0009).
 *
 * The third credential, and the only one that is a *person and a program at the
 * same time*: the token names the workspace in `aud`, the person in `sub`, and
 * the client that holds it in `client_id`. Writes are attributed to the person,
 * which is the whole reason the hosted endpoint speaks OAuth rather than
 * handing out keys.
 *
 * `scopes` is already the intersection of what the token carries and what the
 * person's *current* role in that workspace allows — `apps/api/src/mcp.ts`
 * computes it on every request, so a demotion takes effect before the token
 * expires rather than after.
 */
export interface OAuthPrincipal {
  via?: Record<string, unknown>;
  kind: 'oauth';
  workspaceId: string;
  scopes: string[];
  userId: string;
  /** Which connector is acting: a CIMD document URL, or a registered id. */
  clientId: string | null;
}

export type Principal = ApiKeyPrincipal | SessionPrincipalContext | OAuthPrincipal;

/**
 * The caller's stable id, whichever kind they are.
 *
 * Used wherever a response or a log line has to name the requester without
 * caring how they proved themselves — `/community/v1/auth`'s `jti`, an audit
 * row's actor. Never a token and never an address.
 */
export function principalId(principal: Principal): string {
  return principal.kind === 'api_key' ? principal.keyId : principal.userId;
}

/** What to call the caller in a response: the key's name, or the person's. */
export function principalName(principal: Principal): string {
  if (principal.kind === 'api_key') return principal.keyName;
  if (principal.kind === 'oauth') return principal.clientId ?? principal.userId;
  return principal.name === '' ? principal.email : principal.name;
}

/**
 * Who a write is attributed to, in `links.created_by_id` and on the audit row.
 *
 * A key is `{type: 'api', id: <keyId>}`, so "who merged these two people" has
 * an answer months later even though no human was there. A session — and an
 * OAuth token, which is an agent acting *as* somebody — is
 * `{type: 'user', id: <userId>}`, which is the stronger answer and the one the
 * actor tuple represents. It is why the review queue's decisions name the
 * signed-in person, and why connecting Claude.ai over OAuth rather than
 * pasting a key keeps that true.
 */
export function actorFor(principal: Principal): {
  type: 'api' | 'user';
  id: string;
  clientId?: string;
  via?: Record<string, unknown>;
} {
  return principal.kind === 'api_key'
    ? { type: 'api', id: principal.keyId, clientId: `api:${principal.keyId}` }
    : {
        type: 'user',
        id: principal.userId,
        ...(principal.kind === 'oauth' && principal.via ? { via: principal.via } : {}),
        ...(principal.kind === 'oauth' && principal.clientId
          ? { clientId: `oauth:${principal.clientId}` }
          : {}),
      };
}

export interface ApiEnv {
  Variables: {
    /**
     * Set by `authenticate`, so it is present in every handler it guards and
     * absent in the middleware that runs before it — which is why reading it
     * outside a guarded route has to cope with `undefined`.
     */
    principal: Principal;
    /** Projection for agent-key writes on the Common Room compatibility routes. */
    compatAgentPrivacy?: 'masked' | 'pseudonymous';
    rateLimit: RateLimitVerdict;
    webhookVerified?: () => void;
    webhookDatabase?: (retainedBytes: number) => Promise<void>;
    webhookPending?: Promise<unknown>[];
    /** Set for every request, authenticated or not; echoed as `x-request-id`. */
    requestId: string;
    /**
     * Who is calling, as far as `OCMGR_TRUST_PROXY` lets this process say
     * (ADR 0024). Resolved once, at the edge, by `trustedProxy`; `null` when no
     * address can honestly be named, which is a supported state and not an
     * error. Read it with `clientIp(c)`, never off the headers.
     */
    clientIp: string | null;
    /** The scheme the *client* used, when a proxy is trusted; else `null`. */
    clientProto: 'http' | 'https' | null;
    /**
     * A tracked-link redirect (ADR 0046). The request log then omits the client
     * address and replaces a recipient token in the path, because both would
     * write down who clicked what.
     */
    linkRequest?: boolean;
    metricRoute?: string;
    /**
     * Set by a `/v1` tool route once its input parses: whether the call was a
     * dry run, so the error renderer writes no refusal row for it.
     */
    dryRun?: boolean;
    /**
     * Set by a `/v1` tool route before it reads its input: the tag-filter
     * values (trimmed, lower-cased) that contain a comma and are, whole, the
     * name of a live tag — so `tagNames` keeps "Speaker, 2024" as one name.
     */
    wholeTagNames?: ReadonlySet<string>;
  };
}

export interface AuthOptions {
  db: TenantDb;
  limiter: RateLimiter;
  /**
   * Better Auth, when this process serves humans. Absent on a headless
   * deployment — an API-only container, or a `serve` in a checkout with no
   * `OCMGR_AUTH_SECRET` — and then a cookie is not a credential at all
   * and the only way in is a key.
   */
  auth?: OcmgrAuth | undefined;
  /**
   * How often a key's `last_used_at` is actually written. Every request would
   * be an extra transaction to move a timestamp nobody reads in real time.
   */
  touchIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_TOUCH_INTERVAL_MS = 60_000;

/**
 * How many keys the debounce map remembers. It is keyed on `keyId`, so its
 * natural size is "keys this workspace uses", but nothing in the type system
 * says a process serves one workspace and a map that only grows is a leak
 * waiting for a big enough install. Past this, the oldest entries go; the
 * consequence of evicting one is a redundant `last_used_at` write.
 */
const MAX_TOUCH_ENTRIES = 10_000;

/** The rate-limit rejection `onError` reads back off the thrown error. */
function rateLimitError(verdict: RateLimitVerdict): Error {
  return Object.assign(new Error('rate limit exceeded'), { rateLimited: verdict });
}

/** `Bearer <token>`, case-insensitively, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m === null ? null : (m[1] as string).trim();
}

/** Methods a browser may send cross-site without the page having decided to. */
// OAuth connector callbacks are GET redirects from providers. They bypass Origin checks
// but connect.ts requires an unexpired, single-use state bound to this exact session.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `https://Ocmgr.Example:443/app` → `https://ocmgr.example`, or null. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Is this a state-changing request that a *different* site caused?
 *
 * A session cookie is an ambient credential: the browser attaches it to
 * whatever asks, so the question "did the person mean this" has to be answered
 * from the request itself. `SameSite=Lax` answers most of it — it is why there
 * is no CSRF token here — but it answers it at the granularity of a
 * *registrable domain*, so `evil.example.com` counts as the same site as
 * `ocmgr.example.com` and its `fetch` carries the cookie. On a self-host
 * instance sharing a domain with anything else, that is the whole attack.
 *
 * So every unsafe method presented with a cookie must also be same-origin, by
 * one of the two headers a page cannot forge:
 *
 * - `Origin`, which a browser sends on every unsafe request, and which is the
 *   definitive answer when it *names* an origin — including the cross-site form
 *   POST with `Content-Type: text/plain` that `SameSite` alone would have to
 *   stop.
 * - `Sec-Fetch-Site`, when there is no usable `Origin`. `same-origin` and
 *   `none` (the address bar, a bookmark) are ours; `same-site` is a sibling
 *   subdomain and is refused with the rest.
 *
 * Neither header, on an unsafe method, is refused too: a browser always sends
 * at least one, so the caller is a script — and a script's credential is a
 * bearer token, which never reaches this check.
 *
 * ## `Origin: null` is not an origin
 *
 * The literal string `null` is the serialisation of an *opaque* origin.
 * A browser sends it for a same-origin form POST whose document was
 * served with `Referrer-Policy: no-referrer` (Fetch, "append a request `Origin`
 * header" — the policy that strips the referrer strips the origin with it),
 * from a sandboxed iframe, and after some cross-origin redirects. Comparing it
 * to the trusted origin can only ever fail, so refusing it outright would
 * reject the page's own users' clicks.
 *
 * It is treated as *no* usable `Origin` rather than as a foreign one, which
 * hands the question to `Sec-Fetch-Site` — where a sandboxed cross-site
 * document says `cross-site` and is refused. An accepted request must prove
 * itself with a header the page cannot choose.
 */
export function crossSiteWrite(headers: Headers, method: string, trusted: string | null): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const origin = headers.get('origin');
  if (origin !== null && origin !== '' && origin !== 'null') {
    const expected = trusted === null ? null : originOf(trusted);
    return expected === null || originOf(origin) !== expected;
  }
  const site = headers.get('sec-fetch-site');
  if (site !== null) return !(site === 'same-origin' || site === 'none');
  return true;
}

/**
 * Resolve the caller and charge them a request.
 *
 * The three ways a token can fail — malformed, unknown, revoked — all say the
 * same thing to the caller. Telling an unauthenticated client which one it hit
 * is free information about somebody else's keys; the distinction is in the
 * server's own logs, not in the response.
 */
export function authenticate(options: AuthOptions): MiddlewareHandler<ApiEnv> {
  const touchInterval = options.touchIntervalMs ?? DEFAULT_TOUCH_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const lastTouched = new Map<string, number>();
  const imageLimiter = new RateLimiter(IMAGE_RATE_LIMIT, options.now);
  const take = (key: string, method: string, path: string) => {
    const images = imageRequestBucket(key, method, path);
    return images ? imageLimiter.take(images) : options.limiter.take(key);
  };
  return async (c, next) => {
    // A shared cache cannot distinguish ambient cookie sessions. Private images
    // set their own cache lifetime and vary on both credentials.
    c.header('Cache-Control', 'private, no-store');
    /**
     * A failed authentication is charged to the anonymous bucket, so a
     * key-guessing loop is throttled. Without it the only limiter in the process
     * is one the caller reaches *after* proving who they are, and every attempt
     * that fails is free for ever.
     *
     * The bucket is *per caller* wherever `OCMGR_TRUST_PROXY` lets the
     * process name one (ADR 0024), and the one shared bucket where it does not.
     * That is the difference between a guessing loop throttling itself and a
     * guessing loop throttling everybody else's sign-in with it.
     *
     * It is charged on failure rather than checked up front, and that ordering
     * is the whole design: a key that resolves never touches this bucket, so one
     * client's guessing can never lock a legitimate integration out of the
     * process. A malformed token costs nothing at all — `resolveApiKey` rejects
     * it on the token grammar without a query — and a well-formed guess costs
     * one unique-index probe under a role that can read `api_keys` and nothing
     * else, for as long as the budget lasts.
     */
    const reject = (message: string, hint?: string): never => {
      const verdict = options.limiter.take(anonymousBucket(clientIp(c)));
      for (const [k, v] of Object.entries(rateLimitHeaders(verdict))) c.header(k, v);
      if (!verdict.allowed) throw rateLimitError(verdict);
      throw unauthenticated(message, hint);
    };

    const authorization = c.req.header('authorization');
    const token = bearerToken(authorization);
    if (authorization !== undefined && token === null)
      return reject('this endpoint requires a Bearer API key in the Authorization header');
    /**
     * The session branch, and it is second on purpose.
     *
     * A request that presents a bearer token is asking to be that token, and
     * falling back to a cookie when the token is bad would mean a script with a
     * revoked key silently acting as whoever last signed in on that machine —
     * in a browser, with `SameSite=Lax`, that is a cross-site request away. So
     * a bearer token is resolved as a bearer token or not at all; the cookie is
     * only read when no token was offered.
     */
    if (token === null) {
      if (options.auth === undefined) {
        return reject(
          'this endpoint needs an API key',
          'Ask the instance operator for an API key, then send `Authorization: Bearer ocmgr_live_…`.',
        );
      }
      const session = await resolveSession(options.auth, c.req.raw.headers);
      if (session === null) {
        return reject(
          'this endpoint needs a session or an API key',
          'Sign in at /, or send `Authorization: Bearer ocmgr_live_…` created by a workspace owner in Settings → Access.',
        );
      }
      const crossSite = crossSiteWrite(c.req.raw.headers, c.req.method, options.auth.publicUrl);
      // Charge before workspace and membership refusals too. Cross-site writes
      // spend the caller's anonymous budget, never the cookie owner's: a
      // sibling site must not be able to lock the person's legitimate tab out.
      const verdict = crossSite
        ? options.limiter.take(anonymousBucket(clientIp(c)))
        : take(`user:${session.userId}`, c.req.method, c.req.path);
      c.set('rateLimit', verdict);
      for (const [k, v] of Object.entries(rateLimitHeaders(verdict))) c.header(k, v);
      if (!verdict.allowed) throw rateLimitError(verdict);
      requireExpectedSession(
        c.req.raw.headers,
        session,
        c.req.method === 'GET' || c.req.method === 'HEAD'
          ? { workspace: c.req.query('expected_workspace'), user: c.req.query('expected_user') }
          : undefined,
      );
      /**
       * Signed in, and in no workspace. Not a 401: the browser *is*
       * authenticated and telling it to sign in sends it round a loop it
       * cannot leave. Both causes are named because the person cannot tell
       * them apart from where they are standing.
       */
      if (session.workspaceId === null || session.role === null) {
        throw forbidden(
          `${session.email} is signed in but has no active workspace`,
          `Choose one in the workspace picker, or ask an owner to invite you. On a fresh self-host install, \`ocmgr admin user create --email ${session.email}\` makes you the owner of a workspace.`,
        );
      }
      /*
       * The cookie proved who they are; this proves they meant it. It is after
       * the membership check rather than before so that the two failures stay
       * distinguishable in the log — a stranded session and a cross-site POST
       * are different incidents — and the answer is a 403 either way, because
       * signing in again would not help.
       */
      if (crossSite) {
        throw forbidden(
          'a session cookie cannot authorise a cross-site request',
          `Requests that change something must come from ${options.auth.publicUrl}. A script should send \`Authorization: Bearer ocmgr_live_…\` from \`ocmgr apikey create\` instead.`,
        );
      }
      if (await needsWorkspaceFactor(options.db, session, session.workspaceId))
        throw new ApiError('TWO_FACTOR_REQUIRED', 'Complete two-factor sign-in to continue.');
      const principal: Principal = {
        kind: 'session',
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        scopes: scopesForRole(session.role),
        userId: session.userId,
        email: session.email,
        name: session.name,
        role: session.role,
      };
      c.set('principal', principal);
      await withEventActor(actorFor(principal), next);
      return;
    }
    const resolved = await resolveApiKey(options.db, token);
    if (!resolved.ok) {
      return reject(
        'that API key is not valid for this workspace',
        'Check the token, or ask a workspace owner to issue a new one in Settings → Access.',
      );
    }
    const principal: Principal = {
      kind: 'api_key',
      purpose: resolved.key.purpose,
      workspaceId: resolved.key.workspaceId,
      scopes: resolved.key.scopes,
      keyId: resolved.key.id,
      keyName: resolved.key.name,
    };
    c.set('principal', principal);

    // Limited per key, not per workspace: one runaway script must not lock the
    // workspace's other integrations out.
    const verdict = take(principal.keyId, c.req.method, c.req.path);
    c.set('rateLimit', verdict);
    for (const [k, v] of Object.entries(rateLimitHeaders(verdict))) c.header(k, v);
    if (!verdict.allowed) {
      // Rendered by the surface: our envelope on `/v1`, Common Room's on the
      // compat routes. `onError` reads the verdict back off the context.
      throw Object.assign(new Error('rate limit exceeded'), { rateLimited: verdict });
    }

    const t = now();
    if ((lastTouched.get(principal.keyId) ?? 0) + touchInterval <= t) {
      // Map iteration is insertion-ordered, so deleting and re-inserting makes
      // this an LRU without a second structure.
      lastTouched.delete(principal.keyId);
      if (lastTouched.size >= MAX_TOUCH_ENTRIES) {
        const oldest = lastTouched.keys().next();
        if (oldest.done !== true) lastTouched.delete(oldest.value);
      }
      lastTouched.set(principal.keyId, t);
      // Best effort. A key that works but whose "last used" is a minute stale
      // is fine; a request that fails because the bookkeeping did is not.
      await options.db
        .tenant(principal.workspaceId, (tx) => touchApiKey(tx, principal.keyId))
        .catch(() => undefined);
    }
    await withEventActor(actorFor(principal), next);
  };
}

/** Is this a rate-limit rejection thrown by `authenticate`? */
export function rateLimited(err: unknown): RateLimitVerdict | null {
  const v = (err as { rateLimited?: RateLimitVerdict } | null)?.rateLimited;
  return v ?? null;
}

/**
 * Gate a route on a scope. `admin` implies `write` implies `read`, so a key
 * created with `admin` alone still reads (see `grants` in @ocmgr/db).
 */
export function requireScope(scope: ApiScope): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const principal = c.get('principal');
    if (principal === undefined) {
      throw unauthenticated('this endpoint needs a session or an API key');
    }
    if (!grants(principal.scopes, scope)) {
      // Two callers, two fixes. A key is reissued; a person is promoted by
      // somebody who already has the rights, and telling them to mint a key
      // instead would be telling them to route around their own workspace.
      if (principal.kind === 'session') {
        throw forbidden(
          `you are a ${principal.role} of this workspace and this needs "${scope}"`,
          'Ask an owner of the workspace to do it, or to make you an owner in Settings → Members.',
        );
      }
      throw forbidden(
        `this API key has scopes [${principal.scopes.join(', ') || 'none'}] and this needs "${scope}"`,
        `Issue a key with \`POST /v1/api-keys\` and \`scopes: ["${scope}"]\`.`,
      );
    }
    await next();
  };
}
