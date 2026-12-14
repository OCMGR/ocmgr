/**
 * `/consent` — the page somebody reads before an agent can act as them.
 *
 * Server-rendered, and with no JavaScript at all. Both are deliberate. This is
 * the one screen in ocmgr whose whole job is to state four facts
 * accurately before somebody clicks a button they cannot unclick:
 *
 *   who is asking          the client, and whether its name is one it had to
 *                          control a domain to claim (CIMD) or one it typed
 *                          into a registration form (DCR)
 *   what it will reach     the workspace, by name, not by uuid
 *   what it will be able   the scopes it will actually be granted, which is
 *   to do                  what it asked for narrowed to the person's role
 *   whose name it acts in  theirs; every write is attributed to them
 *
 * A page that can fail to say any of that because a bundle did not load is a
 * page nobody should be approving on, and a self-hosted instance may have no
 * SPA build at all.
 *
 * ## What is trusted here, and what is not
 *
 * The query string is the signed authorization request Better Auth redirected
 * with. Nothing on this page verifies that signature — the plugin does not
 * export the verifier — so everything rendered is *display only*. The grant
 * happens at `POST /auth/oauth2/consent`, which verifies the signature, checks
 * the session, and refuses a scope that was not in the original request. A
 * forged query can therefore produce a misleading page and no grant at all.
 *
 * ## The CSRF posture
 *
 * The same one the session branch of the principal resolver has — an unsafe
 * method presented with a cookie must be same-origin, by `Origin` or by
 * `Sec-Fetch-Site` — and then one more proof that neither of those needs a
 * browser to cooperate.
 *
 * A *document* posts this form rather than a `fetch`, and a document's headers
 * can go missing. `Referrer-Policy: no-referrer` makes a browser serialise its
 * own same-origin POST as `Origin: null` (Fetch, "append a request `Origin`
 * header"); `Sec-Fetch-Site` is Fetch Metadata and not universal.
 *
 * The SPA sends `no-referrer` too. That rule applies only to a request whose
 * mode is not `cors`, and the SPA's fetches are `same-origin`, so each one sets
 * `referrerPolicy: 'same-origin'` itself (`workspaceFetch`, `call` in
 * apps/web/src/api). A form POST's mode is `navigate`, so this page and the "create the app" pages
 * under `/connect` need a policy that preserves their origin.
 *
 * Three things answer it, in order of how little they assume:
 *
 * 1. `Referrer-Policy: same-origin`, so the browser sends the real `Origin`
 *    while keeping the signed authorization query out of a cross-origin
 *    `Referer`: the referrer is sent to this origin and stripped for every other.
 * 2. A **hidden CSRF token** (`packages/auth`'s `form-csrf.ts`), an HMAC over
 *    the session id and the `oauth_query` this page was rendered for. It is
 *    accepted as a third proof of same-site, so a browser that sends neither
 *    header can still consent. A cross-site page can cause a POST; it cannot
 *    read one of ours to learn what to put in it.
 * 3. `crossSiteWrite`, the same function `/v1` uses, and `form-action 'self'`
 *    in the page's own CSP besides.
 */
import {
  CLIENT_IP_HEADER,
  gatewaySlugInResource,
  grantableScopes,
  isLoopback,
  keepOtherWorkspaceConsents,
  listMemberships,
  MCP_SCOPES,
  type Membership,
  mcpResource,
  memberRole,
  type OcmgrAuth,
  oauthScopesForRole,
  resolveSession,
  type SessionPrincipal,
  workspaceInResource,
} from '@ocmgr/auth';
import { needsWorkspaceFactor, type OrganisationRole, schema, type TenantDb } from '@ocmgr/db';
import { failureSummary } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { parseBody } from 'hono/utils/body';
import { readBodyBytes } from './body.js';
import {
  BROWSER_PAGE_STYLE,
  BROWSER_PAGE_STYLE_POLICY,
  html,
  transportSecurity,
} from './browser-page.js';
import { ApiError } from './errors.js';
import type { ApiEnv } from './principal.js';
import { crossSiteWrite } from './principal.js';
import { clientIp } from './trusted-proxy.js';

/** Where the page is served, and what `static.ts` must not swallow. */
export const CONSENT_PATH = '/consent';

const { auditEvents } = schema;

/** A decision and a signed authorization query. 64 KiB is generous for both. */
const MAX_CONSENT_BODY_BYTES = 64 * 1024;

/**
 * The page's own headers. Stricter than the SPA's, because it needs none of
 * what the SPA needs: no script, no image, no font, no network of its own.
 * `form-action 'self'` is the one that matters — it is what stops a rewritten
 * form posting somebody's approval somewhere else.
 */
const CONSENT_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  /*
   * `same-origin`, not `no-referrer`. Both keep the signed authorization query
   * out of a *cross-origin* `Referer`, which is what this header is here for;
   * `no-referrer` additionally makes the browser send `Origin: null` on this
   * page's own form POST, preventing an origin check from recognising it.
   */
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy': [
    "default-src 'none'",
    BROWSER_PAGE_STYLE_POLICY,
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; '),
};

/**
 * The same policy for the handler's plain-text refusals. Hono's `c.text` keeps
 * a caller's `content-type`, so
 * it must not be labelled as a document.
 */
const CONSENT_TEXT_HEADERS: Record<string, string> = {
  ...CONSENT_HEADERS,
  'content-type': 'text/plain; charset=utf-8',
};

/**
 * The page's own headers, with `form-action` widened to the client's
 * registered redirects.
 *
 * Chrome applies `form-action` to the *redirect* a form submission ends in,
 * not only to the URL the form posts to (CSP3 §form-action leaves it to the
 * user agent; Chrome enforces, Firefox does not). The consent POST answers
 * with a 302 to the client's `redirect_uri`, so under a bare `'self'` Chrome
 * would block approvals that redirect to a hosted client. The origins a
 * client registered are exactly the places an approval may legitimately go,
 * so they are the allow-list; a loopback client
 * gets its host with any port, because CIMD lets a native client pick one.
 */
function consentHeaders(formActions: readonly string[]): Record<string, string> {
  const sources = ["'self'", ...formActions];
  const policy = CONSENT_HEADERS['content-security-policy'] ?? '';
  return {
    ...CONSENT_HEADERS,
    'content-security-policy': policy.replace(
      "form-action 'self'",
      `form-action ${sources.join(' ')}`,
    ),
  };
}

/** CSP `form-action` sources for the redirects a client registered. */
function redirectFormActions(uris: readonly string[]): string[] {
  const sources: string[] = [];
  for (const uri of uris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      continue;
    }
    let source: string;
    if (parsed.hostname === '') source = parsed.protocol;
    else if (isLoopback(parsed.hostname)) source = `${parsed.protocol}//${parsed.hostname}:*`;
    else source = parsed.origin;
    if (!/^[A-Za-z0-9.:*[\]/+-]+$/.test(source)) continue;
    if (!sources.includes(source)) sources.push(source);
  }
  return sources;
}

/** What a scope lets an agent do, in the words a community manager would use. */
export const SCOPE_WORDS: Record<string, string> = {
  read: 'Read members, activity, organisations, tags, segments and the review queue. Email addresses stay masked.',
  write:
    'Decide review items, merge and unmerge, and change tags, segments, custom fields and identity fragments; reveal email addresses when explicitly requested. Through configured gateways, the agent can send permitted member information and take actions in external services.',
  admin:
    'Everything above, plus managing connections, routing, destinations, sinks and workspace settings, inviting people and changing workspace roles, undoing pinned merges, and permanently erasing people when confirmed.',
  openid: 'See which account you are signed in as.',
  profile: 'See your name.',
  email: 'See your email address.',
  offline_access:
    'Stay connected without asking you again, until you disconnect it here or in Settings.',
};

const GATEWAY_SCOPE_WORDS = {
  ...SCOPE_WORDS,
  read: 'List the tools available through this gateway.',
  write:
    'Call tools on the external service through this gateway. Calls can send member information allowed by workspace policy and can change records or trigger actions in that service.',
};

export interface ConsentView {
  /** The client id, verbatim: a metadata document URL, or a minted string. */
  clientId: string;
  clientName: string;
  clientUri: string | null;
  /** A CIMD client had to serve a document at its own https URL to be named. */
  verified: boolean;
  /**
   * The domain that had to be controlled for the name above to be claimed, or
   * null for a client that registered itself and claimed nothing.
   */
  verifiedDomain: string | null;
  /**
   * Where the authorization code will be sent, by hostname, deduplicated.
   *
   * MCP 2026-07-28's CIMD security section: an authorization server **MUST**
   * clearly display the redirect URI hostname during authorization. Read from
   * the redirect selected in the signed request, falling back to registration
   * metadata when a request has yet to select one.
   */
  redirectHosts: string[];
  /** CSP `form-action` sources: where an approval may be redirected. */
  formActions: string[];
  /**
   * The selected destination is loopback. The same section asks for an extra
   * warning here, because a metadata document cannot stop one local program
   * impersonating another on 127.0.0.1.
   */
  loopbackOnly: boolean;
  workspaceId: string | null;
  workspaceName: string | null;
  gatewaySlug: string | null;
  role: OrganisationRole | null;
  /** What the client asked for. */
  requested: string[];
  /** What it will get without anybody ticking anything. */
  granted: string[];
  /**
   * `admin`, when the client asked for it and an owner is the one reading.
   *
   * Kept out of `granted` on purpose: it is the only scope that can undo
   * something a person deliberately pinned or move what "the community" means,
   * so it is a second, unticked decision rather than a line in a list somebody
   * scrolls past (ADR 0009, amended).
   */
  adminOffered: boolean;
  /** Why this cannot go ahead, when it cannot. */
  refusal: string | null;
}

/** The signed authorization query, as the redirect handed it to the browser. */
export const oauthQueryOf = (url: string): string => new URL(url).search.replace(/^\?/, '');

/**
 * Everything the page renders, resolved from the query and the session.
 *
 * Three refusals, and each one names a different fix. No `resource` at all is a
 * client that does not speak RFC 8707, which MCP 2026-07-28 requires; a
 * resource for a workspace this person is not in is an invitation they have not
 * had; and a request whose scopes all fall outside their role is a client
 * asking for something nobody could grant it here.
 */
export async function consentView(
  auth: OcmgrAuth,
  input: { publicUrl: string; query: URLSearchParams; session: SessionPrincipal },
): Promise<ConsentView> {
  const clientId = input.query.get('client_id') ?? '';
  const requested = (input.query.get('scope') ?? '').split(' ').filter((s) => s !== '');
  /*
   * Every requested resource, not the first one that parses. RFC 8707 lets a
   * client name several, and the provider stores all of them on the consent
   * and puts all of them in the token's `aud` — so a page that read only the
   * first would say "Connect X to A?" over a grant that also covered B. This
   * screen's whole job is to be accurate before an irreversible click, so a
   * request naming more than one workspace is refused rather than summarised.
   */
  const resources = input.query.getAll('resource');
  const resource = resources.length === 1 ? resources[0] : undefined;
  const workspaceId =
    resource === undefined ? undefined : workspaceInResource(input.publicUrl, resource);
  const gatewaySlug =
    resource === undefined ? null : gatewaySlugInResource(input.publicUrl, resource);

  const [client] = await auth.db
    .select({
      name: auth.tables.oauthClient.name,
      uri: auth.tables.oauthClient.uri,
      discovery: auth.tables.oauthClient.clientDiscoveryId,
      redirectUris: auth.tables.oauthClient.redirectUris,
    })
    .from(auth.tables.oauthClient)
    .where(eq(auth.tables.oauthClient.clientId, clientId))
    .limit(1);

  const verified = client?.discovery === 'cimd';
  // The signed authorization request selects one destination even when the
  // registration lists several, including native clients with a dynamic port.
  const selectedRedirects = input.query.getAll('redirect_uri');
  const destinations = selectedRedirects.length ? selectedRedirects : (client?.redirectUris ?? []);
  const redirects = redirectHosts(destinations);

  const base: ConsentView = {
    clientId,
    clientName: client?.name ?? clientId,
    clientUri: client?.uri ?? null,
    verified,
    verifiedDomain: verified ? hostOf(clientId) : null,
    redirectHosts: redirects.hosts,
    formActions: redirectFormActions(destinations),
    loopbackOnly: redirects.loopbackOnly,
    workspaceId: workspaceId ?? null,
    workspaceName: null,
    gatewaySlug,
    role: null,
    requested,
    granted: [],
    adminOffered: false,
    refusal: null,
  };

  if (workspaceId === undefined) {
    return {
      ...base,
      refusal:
        resources.length > 1
          ? 'This client asked to reach more than one thing at once. Datum gives every workspace its own MCP URL, and connecting an agent to two of them is two separate approvals — so that each one can say which workspace it is about. Connect them one at a time.'
          : 'This client did not say which workspace it wants to reach. Datum gives every workspace its own MCP URL, and a client has to ask for one of them by name (the OAuth `resource` parameter). Check the URL that was pasted into the client — it should end in /mcp/ and a workspace id.',
    };
  }
  if (
    workspaceId === null ||
    (gatewaySlug === null && resource !== mcpResource(input.publicUrl, workspaceId))
  ) {
    return {
      ...base,
      refusal: `This client asked for ${resources.join(', ')}, which is not a workspace on this instance. Its MCP URL should be this instance's own, ending in /mcp/ and a workspace id — copy it from Settings → Agents & connectors.`,
    };
  }
  const memberships = await listMemberships(auth, input.session.userId);
  const workspace = memberships.find((m: Membership) => m.workspaceId === workspaceId);
  const role = await memberRole(auth, input.session.userId, workspaceId);
  if (workspace === undefined || role === null) {
    return {
      ...base,
      refusal: `${input.session.email} is not a member of that workspace, so there is nothing to allow. Ask one of its owners to invite this address from Settings → Members, then try connecting again.`,
    };
  }
  const ceiling = grantableScopes(requested, role);
  /*
   * `admin` comes out of the automatic list and becomes its own checkbox, off
   * by default. Everything else the role allows is granted by pressing Allow,
   * because a page with four checkboxes is a page nobody reads.
   */
  const adminOffered = gatewaySlug === null && ceiling.includes('admin');
  const granted = ceiling.filter((scope) => scope !== 'admin');
  if (granted.filter((s) => (MCP_SCOPES as readonly string[]).includes(s)).length === 0) {
    return {
      ...base,
      workspaceName: workspace.name,
      role,
      /*
       * A client that asked for `admin` alone is refused rather than shown a
       * page whose only offer is the checkbox: `admin` is a *widening* of read
       * and write here (see `oauthScopesForRole`), not a scope that stands on
       * its own, and a token carrying it alone would fail the resource server's
       * own `read` requirement.
       */
      refusal: `This client asked for ${requested.join(', ') || 'nothing'}, and a ${role} of ${workspace.name} can grant ${oauthScopesForRole(role).join(', ')}${adminOffered ? ' — but `admin` on its own is not something an agent can act with, because every tool needs `read` too' : ''}. There is no overlap, so allowing it would connect an agent that could do nothing.`,
    };
  }
  return { ...base, workspaceName: workspace.name, role, granted, adminOffered };
}

/** `https://claude.ai/x/y` → `claude.ai`, or null. Never a port, never a path. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * The distinct hostnames of the displayed redirect destinations.
 *
 * A private-use scheme (`com.example.app:/callback`, which CIMD allows for a
 * native client) has no host at all; it is reported as the scheme, because
 * "this code goes to an application registered on your machine" is the fact
 * somebody needs and an empty line is not.
 */
function redirectHosts(uris: readonly string[]): { hosts: string[]; loopbackOnly: boolean } {
  const hosts: string[] = [];
  for (const uri of uris) {
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      continue;
    }
    const host = parsed.hostname === '' ? parsed.protocol.replace(/:$/, '') : parsed.hostname;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return { hosts, loopbackOnly: hosts.length > 0 && hosts.every(isLoopback) };
}

/** The page, as one string. Styles inline because there is no stylesheet to fetch. */
export function renderConsent(input: {
  view: ConsentView;
  session: SessionPrincipal;
  oauthQuery: string;
  /**
   * The hidden field, minted for this session and this `oauthQuery`. See the
   * CSRF section at the top of the file; it is a third proof of same-site, not
   * a replacement for the two header checks.
   */
  csrf: string;
}): string {
  const { view } = input;
  const scopeWords: Record<string, string> =
    view.gatewaySlug === null ? SCOPE_WORDS : GATEWAY_SCOPE_WORDS;
  const hidden = `<input type="hidden" name="oauth_query" value="${html(input.oauthQuery)}">
           <input type="hidden" name="csrf" value="${html(input.csrf)}">`;
  const body =
    view.refusal !== null
      ? `<h1>Datum cannot connect this</h1>
         <p class="lead">${html(view.clientName)} asked to connect to Datum.</p>
         <p class="refusal">${html(view.refusal)}</p>
         <form method="post" action="${CONSENT_PATH}">
           ${hidden}
           <input type="hidden" name="decision" value="deny">
           <button type="submit" class="secondary">Go back to ${html(view.clientName)}</button>
         </form>`
      : `<h1>Connect ${html(view.verifiedDomain ?? view.clientName)} to ${html(view.workspaceName ?? '')}?</h1>
         <p class="lead">
           ${
             view.verifiedDomain === null
               ? `A client calling itself <strong>${html(view.clientName)}</strong> is asking`
               : `<strong>${html(view.verifiedDomain)}</strong>, which calls itself ${html(view.clientName)}, is asking`
}
           to act in <strong>${html(view.workspaceName ?? '')}</strong> as
           <strong>${html(input.session.email)}</strong>.
         </p>
         <dl class="facts">
           ${view.gatewaySlug === null ? '' : `<dt>Gateway</dt><dd><code>${html(view.gatewaySlug)}</code></dd>`}
           <dt>Identity</dt>
           <dd>${
             view.verified
               ? `Proved. To be named this, somebody had to serve a metadata document at <code>${html(view.clientId)}</code> — so this is ${html(view.verifiedDomain ?? '')}.`
               : `<strong>Unproved.</strong> It registered itself and typed its own name${view.clientUri === null ? '' : ` and address (${html(view.clientUri)})`}. Nothing has checked either. Only continue if <em>you</em> started this, in this client, just now.`
}</dd>
           <dt>Where the code goes</dt>
           <dd>${
             view.redirectHosts.length === 0
               ? 'Nowhere this page can name — the client registered no redirect address. Cancel.'
               : `${view.redirectHosts.map((host) => `<code>${html(host)}</code>`).join(', ')}${
                   view.loopbackOnly
                     ? ' — a program on this computer. Nothing can tell one local program from another, so this is only safe if you know which one you just started.'
                     : ''
                 }`
}</dd>
         </dl>
         <p class="attribution">
           ${
             view.gatewaySlug === null
               ? `Everything it does will be recorded as done by you. A merge, a review
           decision or a tag it makes will carry your name in the history, months
           from now.`
               : 'When this gateway discloses member fields, the workspace records the disclosure under your account.'
}
         </p>
         <form method="post" action="${CONSENT_PATH}" class="actions">
           ${hidden}
           <ul class="scopes">
             ${view.granted
               .map(
                 (scope) =>
                   `<li><code>${html(scope)}</code><span>${html(scopeWords[scope] ?? 'An unrecognised scope.')}</span></li>`,
               )
               .join('')}
           </ul>
           ${
             view.adminOffered
               ? `<label class="optin">
                    <input type="checkbox" name="grant_admin" value="yes">
                    <span><code>admin</code> — ${html(SCOPE_WORDS.admin ?? '')}
                    You are an owner, so you may grant this. It is off unless you turn it on,
                    because it can send data to other systems, change workspace-wide settings
                    and authorize erasure.</span>
                  </label>`
               : ''
}
           ${
             view.granted.length + (view.adminOffered ? 1 : 0) < view.requested.length
               ? `<p class="narrowed">It asked for ${html(view.requested.join(', '))}. You are ${view.role === 'owner' ? 'an owner' : `a ${view.role}`} of this workspace, so it will be given only what is listed above.</p>`
               : ''
}
           <div class="buttons">
             <button type="submit" name="decision" value="deny" class="secondary">Cancel</button>
             <button type="submit" name="decision" value="allow" class="primary">Allow</button>
           </div>
         </form>
         <p class="footnote">You can disconnect this at any time in Settings → Agents &amp; connectors.</p>`;

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Connect an agent — Datum</title>
${BROWSER_PAGE_STYLE}
</head><body><main>${body}</main></body></html>`;
}

export interface ConsentOptions {
  auth: OcmgrAuth;
  publicUrl: string;
  /**
   * The tenant handle, for the audit row a grant leaves behind. `packages/auth`
   * cannot write it — `ocmgr_auth` has no privilege on a tenant table at
   * all — so it is written from here, inside `db.tenant(workspaceId)` like
   * every other write in this process.
   */
  db: TenantDb;
  /** Somewhere to say so when the audit row could not be written. */
  log?: ((message: string, fields: Record<string, unknown>) => void) | undefined;
}

/**
 * Record that somebody connected an agent, in the workspace's own audit trail.
 *
 * Settings → Agents & connectors answers "what is connected *now*"; this
 * answers "who connected what, when, and with which scopes", which is the
 * question asked after the fact and the one a deleted consent row can no longer
 * answer. It matters most for `admin`: the checkbox that grants it is a
 * deliberate act by a named owner and should read as one months later.
 *
 * Best effort. A grant that already happened at the authorization server must
 * not be reported as a failure because a second write did not land — the person
 * would press Allow again and get a second grant. It is logged instead.
 */
export async function recordGrant(
  options: ConsentOptions,
  input: { workspaceId: string; userId: string; clientId: string; kind: string; scopes: string[] },
): Promise<void> {
  try {
    await options.db.tenant(input.workspaceId, (tx) =>
      tx.insert(auditEvents).values({
        actorType: 'user',
        actorId: input.userId,
        action: 'agent.authorised',
        subjects: { clientId: input.clientId, kind: input.kind },
        after: { scopes: input.scopes },
        reason: input.scopes.includes('admin')
          ? 'the owner ticked "grant admin" on the consent page'
          : null,
      }),
    );
  } catch (err) {
    options.log?.('audit write failed', {
      action: 'agent.authorised',
      ws_id: input.workspaceId,
      failure: failureSummary(err),
    });
  }
}

export function mountConsent(app: Hono<ApiEnv>, options: ConsentOptions): void {
  const { auth, publicUrl } = options;
  app.use(CONSENT_PATH, transportSecurity(publicUrl));

  app.get(CONSENT_PATH, async (c) => {
    const session = await resolveSession(auth, c.req.raw.headers);
    const oauthQuery = oauthQueryOf(c.req.url);
    if (session === null) {
      /*
       * Not signed in, which happens when a cookie expires between the
       * authorize redirect and this page. Back to the authorize endpoint rather
       * than to the sign-in page: it is the thing that knows how to send
       * somebody to sign in and bring them back here afterwards, and doing it
       * ourselves would mean this page owning a second copy of that flow.
       */
      return c.redirect(`/auth/oauth2/authorize?${oauthQuery}`, 302);
    }
    if (
      session.workspaceId &&
      (await needsWorkspaceFactor(options.db, session, session.workspaceId))
    )
      return c.redirect(
        `/two-factor/setup?callbackURL=${encodeURIComponent(`${CONSENT_PATH}?${oauthQuery}`)}`,
        302,
      );
    const view = await consentView(auth, {
      publicUrl,
      query: new URLSearchParams(oauthQuery),
      session,
    });
    // Consent can name a different workspace from the browser's active one.
    // Its policy applies too; switching tabs must not bypass enrollment.
    if (
      view.refusal === null &&
      view.workspaceId &&
      view.workspaceId !== session.workspaceId &&
      (await needsWorkspaceFactor(options.db, session, view.workspaceId))
    )
      return c.redirect(
        `/two-factor/setup?callbackURL=${encodeURIComponent(`${CONSENT_PATH}?${oauthQuery}`)}`,
        302,
      );
    const csrf = auth.formCsrf.issue({ sessionId: session.sessionId, payload: oauthQuery });
    return c.html(
      renderConsent({ view, session, oauthQuery, csrf }),
      200,
      consentHeaders(view.formActions),
    );
  });

  /**
   * The button.
   *
   * A form post rather than a `fetch`, so the page needs no script — which
   * means this handler has to do the translation Better Auth's own endpoint
   * would otherwise do for a JSON client: take the form fields, hand them to
   * `/auth/oauth2/consent` as JSON, and redirect the browser to the
   * `redirect_uri` it answers with.
   */
  app.post(CONSENT_PATH, async (c) => {
    const session = await resolveSession(auth, c.req.raw.headers);
    if (session === null) return c.text('Sign in and try again.', 401, CONSENT_TEXT_HEADERS);
    if (
      session.workspaceId &&
      (await needsWorkspaceFactor(options.db, session, session.workspaceId))
    )
      throw new ApiError('TWO_FACTOR_REQUIRED', 'Set up two-factor to continue.');
    /*
     * A form, not a stream. `parseBody` buffers whatever arrives, and while
     * this route needs a session cookie to reach, "any account on the
     * instance" is not a small enough set to hand an unbounded read to. The
     * form is a decision and a signed query — kilobytes. Count the actual
     * stream bytes too: a chunked upload need not declare its length.
     *
     * It is read *before* the same-site check rather than after, because one of
     * the three proofs that check accepts is in the body. The bound above
     * is what makes that safe: a caller that turns out to be cross-site has
     * cost this process one buffered read of at most 64 KiB, and gets a 403.
     */
    let raw: Buffer;
    try {
      raw = await readBodyBytes(c, MAX_CONSENT_BODY_BYTES);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PAYLOAD_TOO_LARGE')
        return c.text(
          'That form was too large to be a consent decision.',
          413,
          CONSENT_TEXT_HEADERS,
        );
      throw error;
    }
    const form = await parseBody(new Request(c.req.raw, { body: new Uint8Array(raw) }));
    const oauthQuery = typeof form.oauth_query === 'string' ? form.oauth_query : '';
    /*
     * Same-site by a header, or by the token this page put in the form. The
     * token is checked against the *live* session and the query actually
     * submitted, so it proves "this browser was shown this decision" and
     * nothing weaker — a token minted for another authorization request, or for
     * somebody else's session, verifies against neither.
     */
    const sameSiteByHeader = !crossSiteWrite(c.req.raw.headers, c.req.method, auth.publicUrl);
    const sameSiteByToken = auth.formCsrf.verify({
      sessionId: session.sessionId,
      payload: oauthQuery,
      token: typeof form.csrf === 'string' ? form.csrf : '',
    });
    // A rendered form carries a binding to the session that saw it. An Origin
    // proves where the click happened, even if another account has since signed in.
    if (
      (form.decision === 'allow' || form.csrf !== undefined) &&
      !sameSiteByToken &&
      sameSiteByHeader
    )
      return c.text(
        'This consent page has changed. Reload it before deciding.',
        409,
        CONSENT_TEXT_HEADERS,
      );
    if (!sameSiteByHeader && !sameSiteByToken) {
      return c.text('That request did not come from this site.', 403, CONSENT_TEXT_HEADERS);
    }
    const accept = form.decision === 'allow';

    /*
     * The narrowing that makes the token honest. `/oauth2/consent` accepts a
     * `scope` that must be a subset of the original request, so the access
     * token really carries `requested ∩ role`, and a member's connector cannot
     * hold `admin` even for the hour before the resource server would have
     * intersected it away.
     */
    const view = await consentView(auth, {
      publicUrl,
      query: new URLSearchParams(oauthQuery),
      session,
    });
    /*
     * The checkbox, and it is checked against `adminOffered` rather than
     * trusted: a form field is a string somebody can send, and the only thing
     * that decides whether `admin` is grantable here is the live role. A
     * `member` who posts `grant_admin=yes` gets exactly what the page would
     * have offered them, which is nothing.
     */
    if (
      accept &&
      view.refusal === null &&
      view.workspaceId &&
      view.workspaceId !== session.workspaceId &&
      (await needsWorkspaceFactor(options.db, session, view.workspaceId))
    )
      throw new ApiError('TWO_FACTOR_REQUIRED', 'Set up two-factor to continue.');
    const grantAdmin = view.adminOffered && form.grant_admin === 'yes';
    const scopes = grantAdmin ? [...view.granted, 'admin'] : view.granted;
    const allow = accept && view.refusal === null;
    const body: Record<string, unknown> = {
      accept: allow,
      oauth_query: oauthQuery,
      ...(allow ? { scope: scopes.join(' ') } : {}),
    };

    const answered = await auth.oauth.submitReviewedConsent(
      new Request(`${auth.publicUrl}/auth/oauth2/consent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // JSON rather than a redirect, so the `redirect_uri` comes back here
          // and this handler is the one that sends the browser on.
          accept: 'application/json',
          cookie: c.req.header('cookie') ?? '',
          origin: auth.publicUrl,
          // Built from scratch rather than forwarded, so nothing a caller sent
          // reaches the library — including who they claimed to be (ADR 0024).
          ...(clientIp(c) === null ? {} : { [CLIENT_IP_HEADER]: clientIp(c) as string }),
        },
        body: JSON.stringify(body),
      }),
    );
    // Only a successful protocol response carries a browser destination.
    // Declining consent is also a success, with access_denied for the client.
    const answer = answered.ok
      ? ((await answered.json().catch(() => null)) as {
          url?: string;
          redirect_uri?: string;
        } | null)
      : null;
    const target = answer?.url ?? answer?.redirect_uri;
    if (typeof target !== 'string' || !target)
      return c.text(
        'That authorization request could not be completed. Start again from the client.',
        answered.status >= 400 && answered.status < 500 ? 400 : 502,
        CONSENT_TEXT_HEADERS,
      );
    if (allow && view.workspaceId !== null) {
      await keepOtherWorkspaceConsents(auth, {
        clientId: view.clientId,
        userId: session.userId,
        resources: new URLSearchParams(oauthQuery).getAll('resource'),
      });
      await recordGrant(options, {
        workspaceId: view.workspaceId,
        userId: session.userId,
        clientId: view.clientId,
        kind: view.verified ? 'cimd' : 'registered',
        scopes,
      });
    }
    return c.redirect(target, 303);
  });
}
