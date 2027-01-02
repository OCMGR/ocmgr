/**
 * `/auth/*` — Better Auth's surface, plus session and connector management.
 *
 * Mounted before the static SPA, which reserves this prefix (`static.ts`,
 * rule 1) so a sign-in POST cannot silently receive `index.html`.
 *
 * Two things are ours rather than the library's:
 *
 * 1. **`GET /auth/context`** — everything the app needs before it knows
 *    anything: which sign-in methods this instance offers, whether this browser
 *    has a session, and which workspaces it can reach. One request at boot
 *    rather than three, and it is the only endpoint that answers usefully to a
 *    caller with no credential at all.
 * 2. **The sign-in budget.** Every unauthenticated attempt to *become* somebody
 *    is charged to the same bucket a bad API key is charged to. That coupling
 *    is deliberate: they are one activity, and giving sign-in its own budget
 *    would mean an attacker gets both. The cost is real and worth naming — a
 *    key-guessing flood also slows sign-in — and the way in when it happens is
 *    `ocmgr admin user create` at a terminal, which never touches HTTP.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Connector, OcmgrAuth } from '@ocmgr/auth';
import {
  CLIENT_IP_HEADER,
  enterpriseGrantAccess,
  hasSamlProvider,
  listConnectors,
  listMemberships,
  lookupSso,
  mcpResource,
  memberRole,
  resetUserTwoFactor,
  revokeConnector,
  SsoError,
  TWO_FACTOR_FRESH_MS,
  writeScimAudit,
} from '@ocmgr/auth';
import { stripTrailingCharacters } from '@ocmgr/core';
import { needsWorkspaceFactor, type TenantDb } from '@ocmgr/db';
import type { WorkspaceLogoRuntime } from '@ocmgr/engine';
import { GrantTargets as GrantTargetsBody, ResetTwoFactorInput } from '@ocmgr/mcp';
import type { Context, Hono } from 'hono';
import { DEFAULT_MAX_BODY_BYTES, readBodyBytes, readJson } from './body.js';
import {
  BROWSER_PAGE_STYLE,
  BROWSER_PAGE_STYLE_POLICY,
  html,
  isHtmlDocument,
  transportSecurity,
} from './browser-page.js';
import { demoPage } from './demo-page.js';
import { ApiError, badRequest, forbidden, unauthenticated } from './errors.js';
import {
  type ApiEnv,
  browserSession,
  crossSiteWrite,
  originOf,
  requireWorkspaceSession,
} from './principal.js';
import {
  anonymousBucket,
  RateLimiter,
  type RateLimitPolicy,
  rateLimitHeaders,
} from './rate-limit.js';
import { scimAnonymousThrottle } from './scim-rate-limit.js';
import { clientIp } from './trusted-proxy.js';
import { contextPhoto, mountUserPhotos, type PhotoDeps } from './user-photos.js';
import { mountWorkspaceLogos, withLogos } from './workspace-logos.js';
import { requireExpectedSession } from './workspace-precondition.js';

/**
 * The paths where a stranger is trying to become somebody.
 *
 * Reading the session, signing out and listing organisations all need a cookie
 * already, so they are not attempts at anything and charging them would let a
 * flood of `get-session` calls lock the sign-in page.
 */
export function isSignInAttempt(path: string): boolean {
  const rest = path.slice('/auth'.length);
  return (
    rest.startsWith('/sso/start') ||
    rest.startsWith('/sso/lookup') ||
    rest.startsWith('/sso/callback') ||
    rest.startsWith('/sso/saml2/sp/acs/') ||
    rest.startsWith('/two-factor/verify-') ||
    rest.startsWith('/two-factor/passkey/') ||
    rest === '/passkey/generate-authenticate-options' ||
    rest === '/passkey/verify-authentication' ||
    rest.startsWith('/sign-in') ||
    rest.startsWith('/sign-up') ||
    rest.startsWith('/magic-link/verify') ||
    rest.startsWith('/callback/') ||
    rest.startsWith('/verify-email')
  );
}

/** Validate only the landing page after sign-in. OAuth authorization and
 * consent have their own registered client redirect URIs. */
function localLanding(value: string, publicUrl: string) {
  if (
    value.length > 8192 ||
    value.trim() !== value ||
    value.startsWith('//') ||
    value.includes('\\') ||
    [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
    !(value.startsWith('/') || /^https?:\/\/[^/]/i.test(value))
  )
    return false;
  const url = URL.parse(value, publicUrl);
  return (
    url !== null &&
    url.origin === new URL(publicUrl).origin &&
    !url.username &&
    !url.password &&
    !/^\/(?:\/|%(?:25)*(?:2f|5c)|l\/)/i.test(url.pathname)
  );
}

export interface AuthContextBody {
  signedIn: boolean;
  /** Which buttons the sign-in page should draw. Never a client secret. */
  methods: { magicLink: boolean; github: boolean; slack: boolean };
  user?: {
    id: string;
    email: string;
    name: string;
    /** Same-origin `/auth/avatar/…` URL, or null to draw the initial. */
    image: string | null;
    /** Where the photo came from, for the label on Account. */
    imageSource: 'upload' | 'github' | 'slack' | 'google' | 'gravatar' | 'initials' | null;
  };
  workspaces?: {
    id: string;
    name: string;
    slug: string;
    role: string;
    /** Same-origin `/auth/workspace-logo/…` URL, or null to draw initials. */
    logo: string | null;
  }[];
  activeWorkspaceId?: string | null;
  twoFactorRequired?: boolean;
  twoFactorEnabled?: boolean;
}

export interface AuthMountOptions {
  db: TenantDb;
  reconcileSubscriptions?(workspaceId: string): Promise<void>;
  auth: OcmgrAuth;
  limiter: RateLimiter;
  /** The instance's own address; every MCP URL and resource comes from it. */
  publicUrl: string;
  /** Whether this instance serves the sign-in screen and its assets. */
  webUi?: boolean;
  maxBodyBytes?: number;
  /** See `ServerDeps.cellCookieDomain`. */
  cellCookieDomain?: string;
  /** Photo lookups; absent means none (tests), `{}` means the egress fetch. */
  photos?: PhotoDeps;
  /** Asks connected sources for a workspace logo; absent means none is looked up. */
  logos?: WorkspaceLogoRuntime;
  /** Sign-in emails per normalised recipient; defaults to `SIGN_IN_EMAIL_RATE_LIMIT`. */
  signInEmailRateLimit?: RateLimitPolicy;
}

/** One row of Settings → Agents & connectors. Never a token, never a secret. */
export interface ConnectorBody {
  enterprise?: {
    issuerId: string;
    issuer: string;
    personName: string;
    disconnectedAt: string | null;
    revokedAt: string | null;
  };
  grantId: string;
  clientId: string;
  name: string;
  uri: string | null;
  kind: Connector['kind'];
  /** Whose account the agent acts as. The revoke call names it. */
  userId: string;
  email: string;
  scopes: string[];
  /** When the person last said yes to this client for this workspace. */
  authorisedAt: string;
  /** When its token was last renewed; null for one that never asked to stay. */
  lastRenewedAt: string | null;
  /** Whether it reaches the workspace's own MCP endpoint. */
  workspace: boolean;
  /** The gateway slugs it reaches. */
  gateways: string[];
  /** True when this is the signed-in person's own connection. */
  mine: boolean;
}

export interface ConnectorsBody {
  /** What to paste into Claude.ai, ChatGPT, Cursor or Claude Code. */
  mcpUrl: string;
  /** Whether this instance can issue tokens at all, or is key-only. */
  oauth: boolean;
  connectors: ConnectorBody[];
}

/** No IdP-supplied markup enters either the outgoing form or the ACS handoff. */
function samlPostForm(action: string, fields: Record<string, string>, cookies: string[] = []) {
  const escapeAttribute = (value: string) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
  const nonce = randomUUID();
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'private, no-store',
    // The ACS needs an Origin on the same-site POST for Better Auth's CSRF check.
    'referrer-policy': 'same-origin',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; form-action ${new URL(action).origin}; base-uri 'none'; frame-ancestors 'none'`,
  });
  for (const cookie of cookies) headers.append('set-cookie', cookie);
  const inputs = Object.entries(fields)
    .map(
      ([name, value]) => `<input type="hidden" name="${name}" value="${escapeAttribute(value)}">`,
    )
    .join('');
  return new Response(
    `<!doctype html><html><head><title>Continue sign-in</title></head><body><form method="post" action="${escapeAttribute(action)}">${inputs}<button type="submit">Continue sign-in</button></form><script nonce="${nonce}">document.forms[0].submit()</script></body></html>`,
    { headers },
  );
}

/** Unsolicited or malformed assertions never reach the SAML parser. */
function samlStartPage(status: 400 | 429 = 400) {
  const title = 'Start sign-in from Datum to access your workspace';
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p><a href="/">Sign in to Datum</a></p></main></body></html>`,
    {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-store',
        'referrer-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      },
    },
  );
}

/**
 * The demo form and its confirmation are static, script-free pages: nothing
 * to frame, nothing to sniff, and the one form posts back here.
 */
const DEMO_PAGE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
} as const;

/** Sign-in emails per normalised recipient. Passkey and SSO sign-in do not send one. */
export const SIGN_IN_EMAIL_RATE_LIMIT = { limit: 10, intervalSeconds: 3600 } as const;

export function mountAuth(app: Hono<ApiEnv>, options: AuthMountOptions): void {
  const { auth, limiter } = options;
  const scimLimiter = new RateLimiter({ limit: 600, intervalSeconds: 60 });
  // Test doubles of the auth instance may omit SCIM; a real one always has it.
  auth.scim?.setTransport((id) => scimLimiter.take(id), options.reconcileSubscriptions);
  auth.scim?.setAudit((event) => writeScimAudit(options.db, event));
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  app.use('/auth/*', transportSecurity(options.publicUrl));
  app.use('/demo', transportSecurity(options.publicUrl));
  app.use('/auth/*', scimAnonymousThrottle());
  const recipients = new RateLimiter(options.signInEmailRateLimit ?? SIGN_IN_EMAIL_RATE_LIMIT);
  const chargeRecipient = (email: unknown) => {
    if (typeof email !== 'string') return;
    const key = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
    const verdict = recipients.take(key);
    if (!verdict.allowed)
      throw Object.assign(new Error('Sign-in email rate limit exceeded'), { rateLimited: verdict });
  };

  const demoHeaders = options.webUi
    ? {
        ...DEMO_PAGE_HEADERS,
        'content-security-policy': `${DEMO_PAGE_HEADERS['content-security-policy']}; style-src 'self'; font-src 'self'`,
      }
    : DEMO_PAGE_HEADERS;
  app.get('/demo', (c) => {
    if (!auth.demoWorkspaceId) return c.notFound();
    return c.html(demoPage('form', options), 200, demoHeaders);
  });
  app.post('/demo', async (c) => {
    if (!auth.demoWorkspaceId) return c.notFound();
    if (crossSiteWrite(c.req.raw.headers, c.req.method, auth.publicUrl))
      throw forbidden('This form must be submitted from this site');
    const verdict = limiter.take(anonymousBucket(clientIp(c)));
    for (const [key, value] of Object.entries(rateLimitHeaders(verdict))) c.header(key, value);
    if (!verdict.allowed)
      throw Object.assign(new Error('rate limit exceeded'), { rateLimited: verdict });
    const bytes = await readBodyBytes(c, maxBody);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    chargeRecipient(form.get('email'));
    const headers = new Headers(c.req.raw.headers);
    headers.set('content-type', 'application/json');
    headers.delete('content-length');
    const response = await auth.handler(
      withClientIp(
        new Request(`${auth.publicUrl}/auth/sign-in/magic-link`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            email: form.get('email'),
            callbackURL: '/',
            metadata: { demoWorkspaceId: auth.demoWorkspaceId },
          }),
        }),
        clientIp(c),
      ),
    );
    if (!response.ok) return response;
    return c.html(demoPage('sent', options), 200, demoHeaders);
  });

  // Session discovery and connector management do database work before the
  // /v1 principal middleware. Bound it separately from the sign-in budget.
  app.use('/auth/*', async (c, next) => {
    // Better Auth returns native Responses, so set the default after routing.
    // Session discovery, membership and provider responses can all be personal.
    const discovery = c.req.path === '/auth/jwks' || c.req.path.startsWith('/auth/.well-known/');
    if (!discovery) c.header('Cache-Control', 'private, no-store');
    if (
      [
        '/auth/context',
        '/auth/oauth/connectors',
        '/auth/oauth/connectors/revoke',
        '/auth/avatar',
      ].includes(c.req.path) ||
      c.req.path.startsWith('/auth/avatar/') ||
      c.req.path.startsWith('/auth/workspace-logo/')
    ) {
      const verdict = limiter.take(`session:${anonymousBucket(clientIp(c))}`);
      for (const [key, value] of Object.entries(rateLimitHeaders(verdict))) c.header(key, value);
      if (!verdict.allowed)
        throw Object.assign(new Error('rate limit exceeded'), { rateLimited: verdict });
    }
    // Protocol callbacks carry their own state, or authenticate independently
    // of the browser. All other cookie mutations share the API's origin check,
    // including new endpoints mounted by Better Auth plugins.
    const path = stripTrailingCharacters(c.req.path, '/');
    const protocol =
      path === '/auth/scim/v2' ||
      path.startsWith('/auth/scim/v2/') ||
      /^\/auth\/oauth2\/(token|introspect|revoke|register|userinfo)$/.test(path) ||
      /^\/auth\/sso\/saml2\/sp\/acs\/[^/]+$/.test(path);
    if (!protocol && c.req.raw.headers.has('cookie')) {
      if (c.req.raw.headers.has('authorization'))
        throw forbidden('Use a signed-in browser session without an Authorization header.');
      if (crossSiteWrite(c.req.raw.headers, c.req.method, auth.publicUrl))
        throw forbidden('a session cookie cannot authorise a cross-site request');
    }
    // Outpost gap: subscription delivery has no knowledge of revoked grants.
    // Capture memberships before leave/remove/delete can remove the last one.
    const changesAccess =
      c.req.method === 'POST' &&
      [
        '/auth/organization/remove-member',
        '/auth/organization/leave',
        '/auth/organization/update-member-role',
        '/auth/oauth/connectors/revoke',
        '/auth/delete-user',
      ].includes(path);
    const boundSessionRequest =
      // Discovery has to see the new identity so a stale tab can recover.
      !protocol &&
      path !== '/auth/context' &&
      (c.req.raw.headers.has('x-ocmgr-user') || c.req.raw.headers.has('x-ocmgr-workspace'));
    const reconcile = changesAccess && options.reconcileSubscriptions !== undefined;
    const session = boundSessionRequest || reconcile ? await browserSession(c, auth) : null;
    if (boundSessionRequest) {
      if (!session) throw unauthenticated('this endpoint needs a session');
      requireExpectedSession(c.req.raw.headers, session);
    }
    const memberships = reconcile && session ? await listMemberships(auth, session.userId) : [];
    await next();
    if (
      c.res.status >= 300 &&
      c.res.status < 400 &&
      /^\/auth\/(?:magic-link\/verify|verify-email|(?:sso\/)?callback\/[^/]+|sso\/saml2\/sp\/acs\/[^/]+)$/.test(
        stripTrailingCharacters(c.req.path, '/'),
      )
    ) {
      const target = c.res.headers.get('location');
      if (target && !localLanding(target, auth.publicUrl)) {
        c.header('location', '/?error=invalid_callback');
      }
    }
    // Somebody opened their email link and the budget refused it. The link is
    // still unused, so show a page that says so rather than a JSON error.
    if (
      c.res.status === 429 &&
      c.req.method === 'GET' &&
      path === '/auth/magic-link/verify' &&
      (c.req.header('accept') ?? '').includes('text/html')
    )
      c.res = new Response(null, { status: 302, headers: { location: '/?error=SIGN_IN_LIMIT' } });
    // Library-rendered error pages need no active content. Preserve the
    // flow-specific directives on SSO and SAML documents.
    if (isHtmlDocument(c.res) && !c.res.headers.has('content-security-policy'))
      c.header(
        'Content-Security-Policy',
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
    if (!discovery && !c.res.headers.has('cache-control'))
      c.header('Cache-Control', 'private, no-store');
    if (c.res.ok)
      for (const membership of memberships)
        void options.reconcileSubscriptions?.(membership.workspaceId).catch(() => {
          console.warn('MCP subscription cleanup failed; the sweep will retry', {
            workspaceId: membership.workspaceId,
          });
        });
  });

  /**
   * Answered without a credential, and it must be: it is what the sign-in page
   * reads to know whether to draw a GitHub button. It says which methods exist
   * and never which client ids they use, so it is a description of the
   * instance rather than of its configuration.
   */
  app.get('/auth/context', async (c) => {
    const session = await browserSession(c, auth);
    if (session === null) {
      return c.json({ signedIn: false, methods: auth.methods } satisfies AuthContextBody);
    }
    const remember = cellCookie(options.publicUrl, options.cellCookieDomain);
    if (remember !== null) c.header('Set-Cookie', remember);
    const [workspaces, photo] = await Promise.all([
      listMemberships(auth, session.userId).then((memberships) =>
        withLogos(options.db, memberships, session.workspaceId, options.logos),
      ),
      contextPhoto(auth, session, options.photos),
    ]);
    return c.json({
      signedIn: true,
      methods: auth.methods,
      user: { id: session.userId, email: session.email, name: session.name, ...photo },
      workspaces: workspaces.map((w) => ({
        id: w.workspaceId,
        name: w.name,
        slug: w.slug,
        role: w.role,
        logo: w.logo,
      })),
      // A session that names a workspace the person has since been removed from
      // reports the id anyway: the picker then shows it as unavailable rather
      // than silently switching them somewhere else.
      activeWorkspaceId: session.workspaceId,
      ...(process.env.OCMGR_WORKFLOWS !== 'off'
        ? { workflows: true, attentionAlerts: process.env.OCMGR_ATTENTION_ALERTS === 'on' }
        : {}),
      twoFactorEnabled: session.twoFactorEnabled,
      twoFactorRequired: await needsWorkspaceFactor(options.db, session, session.workspaceId),
    } satisfies AuthContextBody);
  });

  async function connectorSession(c: Context<ApiEnv>) {
    const session = await browserSession(c, auth);
    if (!session) throw unauthenticated('this endpoint needs a session');
    return requireWorkspaceSession(options.db, session);
  }

  /**
   * The agents connected to the active workspace, for Settings.
   *
   * Under `/auth` rather than `/v1` because it is a capability of the
   * *credential* rather than of the graph — the same argument the rest of this
   * mount rests on, and the same one `REST_WITHOUT_TOOL` records. There is no
   * MCP tool for it deliberately: an agent listing and revoking the tokens
   * other agents hold is a capability worth making a person reach for, and the
   * agent's own access is revoked from the same screen.
   */
  app.get('/auth/oauth/connectors', async (c) => {
    const session = await connectorSession(c);
    const connectors = await listConnectors(auth, {
      publicUrl: options.publicUrl,
      workspaceId: session.workspaceId,
      viewerId: session.userId,
      role: session.role,
    });
    return c.json({
      mcpUrl: mcpResource(options.publicUrl, session.workspaceId),
      oauth: true,
      connectors: connectors.map((connector) => ({
        ...(connector.enterprise ? { enterprise: connector.enterprise } : {}),
        clientId: connector.clientId,
        name: connector.name,
        uri: connector.uri,
        kind: connector.kind,
        userId: connector.userId,
        email: connector.email,
        scopes: connector.scopes,
        grantId: connector.grantId,
        authorisedAt: connector.authorisedAt.toISOString(),
        lastRenewedAt: connector.lastRenewedAt?.toISOString() ?? null,
        workspace: connector.workspace,
        gateways: connector.gateways,
        mine: connector.userId === session.userId,
      })),
    } satisfies ConnectorsBody);
  });

  /**
   * Disconnect one.
   *
   * A `member` may revoke their own; an `owner` may revoke anybody's in the
   * workspace, because "somebody left and their laptop still has Claude
   * connected" is an owner's problem to solve and they cannot solve it if the
   * button is only on the other person's screen.
   */
  app.post('/auth/oauth/connectors/revoke', async (c) => {
    const session = await connectorSession(c);
    // A body that is not an object naming a client is the caller's request to
    // fix: 400 USAGE, like an empty or unparseable one. A 403
    // would send them to look for a permission they do not lack.
    const parsed = await readJson(c, maxBody);
    const body = (
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
    ) as { clientId?: unknown; userId?: unknown; only?: unknown };
    const clientId = body.clientId;
    if (typeof clientId !== 'string' || clientId === '') {
      throw badRequest('name the client to disconnect', 'Send {"clientId": "<client id>"}.');
    }
    // Omitted means the caller's own connector. Present must name somebody:
    // an empty string is malformed, not a request for somebody else's connector.
    if (body.userId !== undefined && (typeof body.userId !== 'string' || body.userId === '')) {
      throw badRequest('userId must be a non-empty string', 'Omit it to disconnect your own.');
    }
    // Optional: what one row of the list reaches. Claude.ai uses one client id
    // for every connector, so without it one Disconnect would remove them all.
    const only = body.only === undefined ? undefined : GrantTargetsBody.safeParse(body.only);
    if (only !== undefined && !only.success) {
      throw badRequest(
        'only must name the endpoints to disconnect',
        'Send {"only": {"workspace": true, "gateways": ["<slug>"]}}, or omit it.',
      );
    }
    const userId = body.userId ?? session.userId;
    if (userId !== session.userId && session.role !== 'owner') {
      throw forbidden(
        'only an owner can disconnect somebody else’s agent',
        'Ask an owner of this workspace, or disconnect your own from your own account.',
      );
    }
    if (userId !== session.userId) {
      // An owner may revoke inside their workspace and nowhere else. Without
      // this, an owner of one workspace could revoke a person's connector in
      // another — the revoke is scoped by resource, but the *target* is not.
      const role = await memberRole(auth, userId, session.workspaceId);
      if (role === null) throw forbidden('that person is not a member of this workspace');
    }
    const { revoked } = await revokeConnector(auth, {
      publicUrl: options.publicUrl,
      workspaceId: session.workspaceId,
      clientId,
      userId,
      only: only?.data,
      enterpriseAccess: enterpriseGrantAccess(auth, options.db, {
        workspaceId: session.workspaceId,
        userId: session.userId,
        admin: session.role === 'owner',
      }),
    });
    if (only?.data && 'grantId' in only.data && revoked === 0)
      throw new ApiError('NOT_FOUND', 'That agent grant is no longer connected to this workspace.');
    return c.json({ revoked });
  });

  mountUserPhotos(app, auth, options.db, options.photos);
  mountWorkspaceLogos(app, auth, options.db);

  app.post('/auth/two-factor/reset', async (c) => {
    if (c.req.header('authorization')) throw forbidden('A human owner session is required.');
    const session = await browserSession(c, auth);
    if (!session) throw unauthenticated('A human owner session is required.');
    if (session.role !== 'owner' || !session.workspaceId)
      throw forbidden('A human owner session is required.');
    if (
      Date.now() - session.createdAt.getTime() >= TWO_FACTOR_FRESH_MS ||
      (session.twoFactorEnabled && !session.factorVerified)
    )
      throw forbidden('Sign in again with an email link before resetting a factor.');
    if (await needsWorkspaceFactor(options.db, session, session.workspaceId))
      throw new ApiError('TWO_FACTOR_REQUIRED', 'Complete two-factor sign-in to continue.');
    const parsed = ResetTwoFactorInput.safeParse(await readJson(c, maxBody));
    if (!parsed.success) throw badRequest('A userId is required.');
    const body = parsed.data;
    const result = await resetUserTwoFactor(options.db, {
      workspaceId: session.workspaceId,
      ownerId: session.userId,
      userId: body.userId,
    }).catch((error: unknown) => {
      if (error instanceof SsoError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND'))
        throw new ApiError(error.code, error.message);
      throw error;
    });
    return c.json(result);
  });

  app.all('/auth/*', async (c) => {
    // Keep protocol endpoints; session client administration uses our scoped services.
    const path = stripTrailingCharacters(c.req.path, '/');
    if (
      (path.startsWith('/auth/oauth2/') &&
        ![
          'authorize',
          'consent',
          'continue',
          'token',
          'introspect',
          'revoke',
          'userinfo',
          'end-session',
          'end-session/confirm',
          'register',
          // A person's own consents; scopes still intersect live consent and role.
          'get-consent',
          'get-consents',
          'update-consent',
          'delete-consent',
        ].includes(path.slice('/auth/oauth2/'.length))) ||
      path.startsWith('/auth/admin/oauth2/') ||
      ((path === '/auth/scim' || path.startsWith('/auth/scim/')) &&
        path !== '/auth/scim/v2' &&
        !path.startsWith('/auth/scim/v2/'))
    )
      return c.notFound();
    // SCIM uses the resolved address only in its anonymous counter. Do not
    // hand it to Better Auth's sign-in IP handling or audit context.
    const ip =
      c.req.path === '/auth/scim/v2' || c.req.path.startsWith('/auth/scim/v2/')
        ? null
        : clientIp(c);
    const samlAcs =
      c.req.method === 'POST' && /^\/auth\/sso\/saml2\/sp\/acs\/[^/]+$/.test(c.req.path);
    if (isSignInAttempt(c.req.path)) {
      /*
       * Per caller where the deployment can name one (ADR 0024), and the
       * instance-wide bucket where it cannot. This is the limiter that
       * actually bounds the sign-in page: it runs *before* Better Auth sees
       * the request, so the library's own per-path budget — which cannot see
       * past the proxy and is documented in `packages/auth` as shared — is the
       * looser of the two rather than the only one.
       */
      const verdict = limiter.take(anonymousBucket(clientIp(c)));
      for (const [k, v] of Object.entries(rateLimitHeaders(verdict))) c.header(k, v);
      if (!verdict.allowed) {
        if (samlAcs) return samlStartPage(429);
        // Thrown rather than returned, so `onError` renders it in the same
        // envelope every other 429 on this origin uses.
        throw Object.assign(new Error('rate limit exceeded'), { rateLimited: verdict });
      }
    }
    if (c.req.path === '/auth/sso/start' && ['GET', 'POST'].includes(c.req.method)) {
      const posting = c.req.method === 'POST';
      if (posting && crossSiteWrite(c.req.raw.headers, c.req.method, auth.publicUrl))
        throw forbidden('Start sign-in from this site.');
      const params = posting
        ? new URLSearchParams((await readBodyBytes(c, maxBody)).toString('utf8'))
        : new URL(c.req.url).searchParams;
      const providerId = params.get('providerId');
      if (!providerId || !/^[A-Za-z0-9_-]{1,128}$/.test(providerId))
        throw badRequest('A providerId is required.');
      // Preserve invitation and OAuth consent destinations, but only local paths.
      const callbackURL = params.get('callbackURL') ?? '/';
      if (!callbackURL.startsWith('/') || !localLanding(callbackURL, auth.publicUrl))
        throw badRequest('The callback URL must be a local path.');
      const site = c.req.header('sec-fetch-site');
      const referer = c.req.header('referer');
      const externalNavigation =
        site === 'cross-site' ||
        site === 'same-site' ||
        (site === undefined &&
          referer !== undefined &&
          originOf(referer) !== originOf(auth.publicUrl));
      if (!posting && externalNavigation) {
        // The form posts only here and the POST checks Origin. Omit form-action:
        // browsers also apply it to the resulting redirect to the configured IdP.
        return c.html(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Continue sign-in</title>${BROWSER_PAGE_STYLE}</head><body><main><h1>Continue sign-in to Datum</h1><form method="post" action="/auth/sso/start"><input type="hidden" name="providerId" value="${html(providerId)}"><input type="hidden" name="callbackURL" value="${html(callbackURL)}"><button type="submit" class="primary">Continue sign-in</button></form></main></body></html>`,
          200,
          {
            'cache-control': 'private, no-store',
            'referrer-policy': 'same-origin',
            'x-content-type-options': 'nosniff',
            'content-security-policy': `default-src 'none'; ${BROWSER_PAGE_STYLE_POLICY}; base-uri 'none'; frame-ancestors 'none'`,
          },
        );
      }
      const headers = new Headers(c.req.raw.headers);
      headers.set('content-type', 'application/json');
      headers.set('origin', auth.publicUrl);
      headers.delete('content-length');
      const started = await auth.handler(
        withClientIp(
          new Request(`${auth.publicUrl}/auth/sign-in/sso`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ providerId, callbackURL }),
          }),
          clientIp(c),
        ),
      );
      if (!started.ok) return started;
      const body = (await started.json()) as {
        url?: string;
        samlPost?: { SAMLRequest: string; RelayState: string };
      };
      if (!body.url) throw badRequest('SSO did not return an authorization URL.');
      if (body.samlPost) {
        return samlPostForm(
          body.url,
          {
            SAMLRequest: body.samlPost.SAMLRequest,
            RelayState: body.samlPost.RelayState,
          },
          started.headers.getSetCookie(),
        );
      }
      const responseHeaders = new Headers({
        location: body.url,
        'cache-control': 'private, no-store',
      });
      for (const cookie of started.headers.getSetCookie())
        responseHeaders.append('set-cookie', cookie);
      return new Response(null, { status: 302, headers: responseHeaders });
    }
    if (c.req.path === '/auth/sso/lookup' && c.req.method === 'GET') {
      const value = c.req.query('email') ?? c.req.query('domain') ?? '';
      if (value.length > 320) throw badRequest('Email or domain is too long.');
      return c.json(await lookupSso(auth, value));
    }
    // Bound the original stream before handing it off; never tee an upload.
    if (c.req.raw.body === null) {
      if (samlAcs) return samlStartPage();
      return auth.handler(withClientIp(c.req.raw, ip));
    }
    let body: Buffer;
    try {
      body = await readBodyBytes(c, maxBody);
    } catch (error) {
      if (samlAcs) return samlStartPage();
      throw error;
    }
    if (samlAcs) {
      if (
        c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !==
        'application/x-www-form-urlencoded'
      )
        return samlStartPage();
      const form = new URLSearchParams(body.toString('utf8'));
      const response = form.get('SAMLResponse');
      const state = form.get('RelayState');
      if (
        !response ||
        form.getAll('SAMLResponse').length !== 1 ||
        form.getAll('RelayState').length > 1
      )
        return samlStartPage();
      if (!state) {
        const providerId = c.req.path.split('/').at(-1) ?? '';
        if (!(await hasSamlProvider(auth, providerId))) return samlStartPage();
        // Inspect only the form envelope. Never decode or forward this assertion.
        const start = new URL('/auth/sso/start', options.publicUrl);
        start.searchParams.set('providerId', providerId);
        return new Response(null, {
          status: 303,
          headers: { location: start.href, 'cache-control': 'private, no-store' },
        });
      }
      // Restore the Lax state cookie through a same-origin document before auth.
      if (c.req.query('resume') !== '1') {
        return samlPostForm(new URL(`${c.req.path}?resume=1`, auth.publicUrl).href, {
          SAMLResponse: response,
          RelayState: state,
        });
      }
    }
    if (path === '/auth/sign-in/magic-link' && c.req.method === 'POST') {
      let input: { email?: unknown };
      try {
        input = JSON.parse(body.toString('utf8'));
      } catch {
        throw badRequest('Invalid JSON.');
      }
      chargeRecipient(input?.email);
    }
    const request = new Request(c.req.raw, { body: new Uint8Array(body) });
    const response = await auth.handler(withClientIp(request, ip));
    // Validation errors returned directly by the plugin must also be browser pages.
    if (samlAcs && response.status >= 400)
      return samlStartPage(response.status === 429 ? 429 : 400);
    return response;
  });
}

/**
 * Hand Better Auth the client's address, or none at all (ADR 0024).
 *
 * The library needs one for its own per-path budgets and is configured to read
 * exactly one header, {@link CLIENT_IP_HEADER}. Every request that reaches the
 * library goes through here first, and the header is *always* written — set to
 * what the edge resolved, or removed outright — so a value a caller sent under
 * that name can never survive to be believed.
 *
 * "Every request" is the load-bearing half and is not only this mount: the two
 * discovery documents in `well-known.ts` hand Better Auth the caller's own
 * `Request`. Without filtering, a caller could set the header there and choose
 * which of the library's rate-limit buckets its request is charged to.
 * Exported so there is one way to do it, and `security.test.ts` asserts the
 * header never survives on either path.
 *
 * Removing it rather than leaving it empty matters: an empty string is not an
 * address, and Better Auth would fall through to its own default header, which
 * is the spoofable one.
 */
/**
 * `datum_workspace=<this host>` on the cell domain, so login.ocmgr.com can send
 * a returning visitor straight back (ADR 0049's amendment). It names
 * a host and nothing else: it is a hint, never a credential, and the directory
 * only honours it for a registered, active cell.
 */
export function cellCookie(publicUrl: string, domain: string | undefined): string | null {
  if (!domain) return null;
  const url = new URL(publicUrl);
  const host = url.hostname.toLowerCase();
  const suffix = domain.toLowerCase().replace(/^\./, '');
  if (url.protocol !== 'https:' || !host.endsWith(`.${suffix}`)) return null;
  return `datum_workspace=${host}; Domain=${suffix}; Path=/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax`;
}

export function withClientIp(request: Request, ip: string | null): Request {
  const headers = new Headers(request.headers);
  if (ip === null) headers.delete(CLIENT_IP_HEADER);
  else headers.set(CLIENT_IP_HEADER, ip);
  return new Request(request, { headers });
}
