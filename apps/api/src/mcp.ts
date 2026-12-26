import {
  auditActorNames,
  authNoteMentions,
  enterpriseTokenGrant,
  workspaceMemberContact,
} from '@ocmgr/auth';
import { withAuditAttribution } from '@ocmgr/db';
import { agentPrivacyMode } from '@ocmgr/engine';
import { activeTraceId } from '@ocmgr/telemetry';
/**
 * `/mcp/{workspace}` — the hosted MCP server, as an OAuth 2.1 protected
 * resource (ADR 0009).
 *
 * The same tool definitions `ocmgr mcp` serves over stdio, reached over
 * streamable HTTP by Claude.ai, ChatGPT, Cursor and Claude Code. Nothing about
 * a tool changes; `packages/mcp` is transport-agnostic.
 *
 * ## Stateless, and rebuilt per request
 *
 * A new `McpServer` and a new transport per request, closed after it. That is
 * not a simplification but the design: a tool handler closes over a
 * `ToolContext` carrying *this caller's* workspace, actor and scopes, so a
 * server held across requests would be a server bound to whoever connected
 * first. Being stateless also means no session table, no sticky routing and no
 * resumption store: no session id generator, `enableJsonResponse`, one request
 * and one JSON response.
 *
 * ## Three credentials, one door
 *
 * An OAuth access token is the point of all this, but `ocmgr_live_…` must keep
 * working here: a script that already reads `/v1` should be able to point an
 * agent framework at the same instance without a browser. So a key is resolved
 * as a key — its grammar is unambiguous — and everything else goes to the token
 * guard, which answers the RFC 9728 challenge that starts the authorization
 * dance. A *bad* key is not retried as an OAuth token, for the same reason the
 * `/v1` resolver never falls back to the cookie beside it.
 *
 * ## Scope step-up
 *
 * A `read` token calling a write tool is a 403 with
 * `WWW-Authenticate: Bearer error="insufficient_scope", scope="write"`, so the
 * client can ask for more in one round trip. That decision has to be made
 * *before* the JSON-RPC message reaches the server — an exception thrown inside
 * a tool handler becomes a tool result, not an HTTP status — which is why the
 * body is read here and the tool name looked up.
 *
 * ## And the same billing gate
 *
 * For exactly the same reason, and asked of the same object `/v1` is mounted
 * behind: a request that calls a write tool on a workspace whose plan has
 * lapsed is 402, and one that only reads is not (ADR 0018). This is a write
 * surface like any other, and the one an agent is most likely to be holding
 * when it reads `workspace_stats.billing.writes` and decides whether a failure
 * was a bug.
 */

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  consentGrant,
  emailsForUsers,
  enterpriseClientAccess,
  insufficientScope,
  type McpGuard,
  type McpScope,
  mcpResource,
  memberRole,
  oauthScopesForRole,
  protectedResourceMetadata,
  scimAccess,
  ssoAccess,
  trustedIssuerAccess,
  workspaceAccess,
} from '@ocmgr/auth';
import { grants, isApiKeyToken, isWorkspaceId, resolveApiKey, touchApiKey } from '@ocmgr/db';
import { failureSummary, getWorkspaceIdentity } from '@ocmgr/engine';
import {
  type AgentPrivacyCache,
  createMcpServer,
  directContext,
  feedbackNotifyOption,
  hostedHeaderError,
  hostedProtocolRequest,
  hostedProtocolResponse,
  parseToolListMode,
  TOOLS_BY_NAME,
  ToolAccessError,
} from '@ocmgr/mcp';
import { Hono } from 'hono';
import { exemptFromGate, type PlanGate, paymentRequired } from './billing-gate.js';
import { DEFAULT_MAX_BODY_BYTES, parseJsonBytes, readBodyBytes } from './body.js';
import { ApiError } from './errors.js';
import { chargeExplore, exploreAccess } from './explore-access.js';
import { type ApiEnv, bearerToken, type Principal } from './principal.js';
import {
  anonymousBucket,
  type RateLimiter,
  type RateLimitVerdict,
  rateLimitHeaders,
} from './rate-limit.js';
import { clientIp } from './trusted-proxy.js';
import type { ServerDeps } from './types.js';
import { VERSION } from './version.js';

/**
 * The workspace this path names, in the one spelling the authorization server
 * will accept, or null.
 *
 * Lower-cased rather than passed through, and that is not cosmetic: a uuid
 * matches case-insensitively, so `/mcp/8B3F…` is a real route — but
 * `ensureResource` mints the resource row only for the canonical spelling, so a
 * client that discovered through the upper-case URL would be handed a resource
 * identifier the token endpoint then answers `invalid_target` for. One
 * workspace, one resource identifier, one `aud`.
 */
export function canonicalWorkspace(value: string): string | null {
  return isWorkspaceId(value) ? value.toLowerCase() : null;
}

/** The scope a tool needs: its `write` flag, and nothing else to keep in step. */
export const scopeForTool = (name: string): McpScope =>
  TOOLS_BY_NAME.get(name)?.write === true ? 'write' : 'read';

/** The tool named by a JSON-RPC `tools/call` message. */
export function calledTool(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const message = body as { method?: unknown; params?: { name?: unknown } };
  if (message.method !== 'tools/call') return null;
  const name = message.params?.name;
  return typeof name === 'string' ? name : null;
}

/**
 * Tool calls use the tool’s scope. Events and server/discover require read.
 * Other protocol messages, including initialize, tools/list and ping, require
 * authentication with no additional method-specific scope.
 *
 * A batch is refused before this is asked, but should that order ever change
 * an array must not read as a protocol message that needs nothing: it fails
 * closed at `write`.
 */
export function scopeForBody(body: unknown): McpScope | null {
  if (Array.isArray(body)) return 'write';
  if (
    body &&
    typeof body === 'object' &&
    'method' in body &&
    typeof body.method === 'string' &&
    (body.method.startsWith('events/') || body.method === 'server/discover')
  )
    return 'read';
  const tool = calledTool(body);
  return tool === null ? null : scopeForTool(tool);
}

export interface McpRouterOptions extends ServerDeps {
  /** `OCMGR_PUBLIC_URL`. Every resource identifier is derived from it. */
  publicUrl: string;
  /**
   * The token verifier, absent on an instance with no authorization server —
   * a headless container, or a `serve` with no `OCMGR_AUTH_SECRET`. Then
   * `/mcp/{workspace}` still answers to an API key, and says so.
   */
  guard?: McpGuard | undefined;
  /**
   * The process-wide budget, shared with `/v1` and `/community/v1`.
   *
   * Charged per credential once one resolves, and to the shared anonymous
   * bucket when one does not — the same ordering `authenticate` uses, and for
   * the same reason: a client guessing tokens must not be able to lock a
   * working connector out of the process.
   */
  limiter: RateLimiter;
  /**
   * The billing gate (ADR 0018), on an instance that sells itself.
   *
   * Absent on every self-host install, and then nothing here asks about a plan
   * at all. Present, it is the *same* gate `/v1` is mounted behind — one cache,
   * one answer — asked here rather than in front of the route because whether
   * a POST to this endpoint writes is the tool name inside its body. Without
   * this, `workspace_stats.billing.writes: false` would be a claim an agent
   * could disprove by calling a write tool at the address it is already
   * connected to.
   */
  planGate?: PlanGate | undefined;
}

/** `"read write"` → `["read", "write"]`. An absent claim is no scopes at all. */
export const claimScopes = (claims: Record<string, unknown>): string[] =>
  typeof claims.scope === 'string' ? claims.scope.split(' ').filter((s) => s !== '') : [];

export function mcpRouter(deps: McpRouterOptions): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  /**
   * RFC 9728, per workspace, unauthenticated because a client fetches it
   * *before* it has anything to authenticate with.
   *
   * It answers for any well-formed workspace id whether or not that workspace
   * exists. A 404 would be an unauthenticated oracle for "is there a workspace
   * with this id here", and the document says nothing that is not already true
   * of every workspace on the instance.
   */
  app.get('/.well-known/oauth-protected-resource/mcp/:workspace', (c) => {
    const workspaceId = canonicalWorkspace(c.req.param('workspace'));
    if (workspaceId === null) return c.notFound();
    return c.json(protectedResourceMetadata({ publicUrl: deps.publicUrl, workspaceId }), 200, {
      // The same budget the plugin gives its own metadata: long enough to
      // matter, short enough that rotating a key is not a day-long outage.
      'cache-control': 'public, max-age=15, stale-while-revalidate=15, stale-if-error=86400',
    });
  });

  /*
   * One `mcp request` line per parsed JSON-RPC message, written once its
   * response body has been sent, so the line says how the request ended: the
   * HTTP status, the body's size and how long it took. This distinguishes a
   * refusal from an oversized or slow tools/list. Keyed by the raw request,
   * which the handler and this middleware share.
   */
  const pendingLog = new WeakMap<Request, Record<string, unknown>>();
  app.use('/mcp/:workspace', async (c, next) => {
    const startedAt = Date.now();
    await next();
    const fields = pendingLog.get(c.req.raw);
    if (fields === undefined || deps.requestLog === undefined) return;
    const status = c.res.status;
    c.res = countedResponse(c.res, (bytes) =>
      deps.requestLog?.('mcp request', { ...fields, status, bytes, ms: Date.now() - startedAt }),
    );
  });

  app.all('/mcp/:workspace', async (c) => {
    const workspaceId = canonicalWorkspace(c.req.param('workspace'));
    if (workspaceId === null) return c.notFound();
    const resource = mcpResource(deps.publicUrl, workspaceId);
    try {
      const values = c.req.queries('tools');
      if (values && values.length !== 1) throw new Error('Duplicate tools parameter');
      parseToolListMode(c.req.query('tools'));
    } catch {
      return jsonRpc(
        400,
        'MCP tools must be full, act or omitted for the compact default (?tools=full)',
      );
    }

    /*
     * GET opens the standalone server-to-client SSE stream and DELETE ends a
     * session; a stateless server has neither. The spec's answer to both is
     * 405, and saying so is better than opening a stream that will never carry
     * anything and holding the connection open for it.
     */
    if (c.req.method !== 'POST') {
      return jsonRpc(
        405,
        c.req.method === 'GET'
          ? 'this server opens no server-to-client stream; POST a JSON-RPC request'
          : c.req.method === 'DELETE'
            ? 'this server keeps no sessions, so there is none to end'
            : `${c.req.method} is not how MCP is spoken here`,
        { Allow: 'POST' },
      );
    }

    /** Charge a bucket, and answer 429 as JSON-RPC when it is empty. */
    const charge = (bucket: string): RateLimitVerdict => {
      const verdict = deps.limiter.take(bucket);
      for (const [k, v] of Object.entries(rateLimitHeaders(verdict))) c.header(k, v);
      return verdict;
    };
    /*
     * The unauthenticated budget, per caller where this deployment can name one
     * and shared where it cannot (ADR 0024). Resolved once for the request so
     * that the gate below and the charge at the end are the same bucket.
     */
    const anonymous = anonymousBucket(clientIp(c));
    const tooMany = (verdict: RateLimitVerdict): Response =>
      jsonRpc(
        429,
        `rate limit exceeded: ${verdict.limit} requests per ${verdict.intervalResetSeconds}s`,
        rateLimitHeaders(verdict) as Record<string, string>,
      );

    /*
     * Read once, here, because the scope a request needs depends on which tool
     * it names — and the transport is handed the parsed value rather than a
     * stream it cannot rewind.
     *
     * With a ceiling, and that is the whole point of doing it through
     * `readBodyBytes` rather than `json()`: this route is reachable with no
     * credential at all — it *has* to be, since the 401 is how a client
     * discovers where to authorise — so an unbounded read here would be a body
     * the size of the container's RAM from a stranger, buffered before the
     * limiter has been charged and before anything has been verified.
     */
    let body: unknown;
    try {
      body = parseJsonBytes(await readBodyBytes(c, deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES));
    } catch (err) {
      if (err instanceof ApiError) {
        const verdict = charge(anonymous);
        if (!verdict.allowed) return tooMany(verdict);
        return jsonRpc(413, err.message);
      }
      /*
       * Not JSON. Answered here rather than passed on as `undefined`, which
       * would send the transport back to a stream this has already read — and
       * it is the answer the transport would have given anyway, code and all.
       */
      const verdict = charge(anonymous);
      if (!verdict.allowed) return tooMany(verdict);
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32700, message: 'Parse error: Invalid JSON' },
          id: null,
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    pendingLog.set(c.req.raw, mcpRequestLogFields(body, c.req.raw));
    // MCP does not support batches, but the SDK dispatches every item
    // concurrently and buffers every reply. Even tiny tools/list messages can
    // amplify a single rate-limit charge into gigabytes of response data.
    // Refuse arrays before authentication, database work or SDK dispatch.
    if (Array.isArray(body)) {
      const verdict = charge(anonymous);
      if (!verdict.allowed) return tooMany(verdict);
      // -32600 is JSON-RPC's Invalid Request, which is what a batch is here.
      return jsonRpc(
        400,
        'MCP batches are not supported; send one JSON-RPC message per request',
        {},
        -32600,
      );
    }
    const needed = scopeForBody(body);

    const presented = bearerToken(c.req.header('authorization'));
    if (presented !== null && isApiKeyToken(presented)) {
      const resolved = await resolveApiKey(deps.db, presented);
      if (!resolved.ok || resolved.key.workspaceId !== workspaceId) {
        const verdict = charge(anonymous);
        if (!verdict.allowed) return tooMany(verdict);
        return challenge401(resource, 'that API key is not valid for this workspace');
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
      const verdict = charge(principal.keyId);
      c.set('rateLimit', verdict);
      if (!verdict.allowed) return tooMany(verdict);
      // Denied tool calls spend the key's budget too, just as OAuth calls do.
      if (needed !== null && !grants(principal.scopes, needed)) {
        return challenge403(resource, needed);
      }
      /*
       * Best effort, and undebounced unlike `/v1`'s: an agent framework calls
       * this a few times a minute rather than a few times a second, and a key
       * that an agent has been using all week reading "never used" in Settings
       * is how somebody revokes a working credential.
       */
      await deps.db
        .tenant(workspaceId, (tx) => touchApiKey(tx, principal.keyId))
        .catch(() => undefined);
      return serve(deps, c.req.raw, body, {
        workspaceId,
        needed,
        exploreAccess: exploreAccess(deps, c.req.raw, principal, deps.limiter),
        scopes: ['read', 'write', 'admin'].filter((scope) =>
          grants(principal.scopes, scope as McpScope),
        ),
        writeEnabled: grants(principal.scopes, 'write'),
        adminEnabled: grants(principal.scopes, 'admin'),
        actor: { type: 'api', id: principal.keyId, clientId: `api:${principal.keyId}` },
      });
    }

    const auth = deps.auth;
    if (deps.guard === undefined || auth === undefined) {
      return challenge401(
        resource,
        'this instance has no authorization server; send `Authorization: Bearer ocmgr_live_…`',
      );
    }

    /*
     * Verifying a token is a signature check against a fetched key set and, for
     * a DPoP-bound token, a second one over the proof. A flood of forged
     * tokens would buy all of that for nothing, so the anonymous bucket
     * gates the work rather than only recording it: refuse before verifying
     * when it is already empty, and charge it when verification fails. A
     * caller with a working token never touches it — the same ordering
     * `authenticate` uses on `/v1`, one step earlier because the work here is
     * cryptographic rather than a single indexed read.
     */
    const gate = deps.limiter.peek(anonymous);
    if (!gate.allowed) return tooMany(gate);

    const verified = await deps.guard.protect(resource, async (request, claims) => {
      /*
       * The token said which workspace (`aud`, checked by the guard) and who
       * (`sub`). The *membership* says what they may do now: a token minted for
       * an owner who has since been made a member — or removed from the
       * workspace entirely — must not still carry what it was minted with. This
       * is the authoritative intersection. The consent page applies the same
       * rule earlier so the token itself is honest about what it can do, but a
       * role can change after a token is issued and this is where that lands.
       */
      const userId = typeof claims.sub === 'string' ? claims.sub : null;
      if (userId === null) return challenge401(resource, 'that token names no subject');
      /*
       * Is the grant still on file? An access token is a JWT and cannot be
       * recalled, so without this "Disconnect" in Settings would mean
       * "disconnected within the hour". One indexed probe, beside the
       * membership lookup that is already happening.
       */
      const clientId = typeof claims.client_id === 'string' ? claims.client_id : null;
      const liveGrant = () =>
        clientId === null
          ? Promise.resolve(null)
          : claims.ocmgr_enterprise === true
            ? enterpriseTokenGrant(auth, {
                clientId,
                userId,
                resource,
                grantId: claims.ocmgr_grant,
                generation: claims.ocmgr_grant_generation,
              })
            : consentGrant(auth, { clientId, userId, resource });
      const consent = await liveGrant();
      const via =
        claims.ocmgr_enterprise === true && typeof claims.act === 'object' && claims.act !== null
          ? (claims.act as Record<string, unknown>)
          : undefined;
      if (consent === null || claims.ocmgr_grant !== consent.id) {
        return challenge401(
          resource,
          'that authorisation has been withdrawn; connect the agent again',
        );
      }
      const role = await memberRole(auth, userId, workspaceId);
      const allowed = new Set<string>(oauthScopesForRole(role));
      // A JWT keeps its original scope claims after a person narrows consent.
      // Both current consent and current membership must still permit them.
      const scopes = claimScopes(claims).filter(
        (s) => allowed.has(s) && consent.scopes.includes(s),
      );
      /*
       * Per person, as a session is: one runaway agent must not lock a
       * colleague's out of the same workspace. Charge before either scope
       * denial, including when changed membership or consent leaves no scope.
       */
      const verdict = charge(`user:${userId}`);
      c.set('rateLimit', verdict);
      if (!verdict.allowed) return tooMany(verdict);
      if (scopes.length === 0) {
        /*
         * A plain 403 with no challenge, and that is the point: re-authorizing
         * cannot make somebody a member of a workspace, so sending them round
         * the consent flow again would be a loop with a friendly face on it.
         */
        return jsonRpc(
          403,
          role === null
            ? 'that account is not a member of this workspace'
            : 'that token carries no scope this workspace grants',
        );
      }
      c.set('principal', {
        kind: 'oauth',
        workspaceId,
        scopes,
        userId,
        clientId,
        ...(via ? { via } : {}),
      });
      // Own-subscription inspection accepts read or write.
      const subscriptionRead =
        calledTool(body) === 'list_event_subscriptions' && grants(scopes, 'read');
      if (needed !== null && !scopes.includes(needed) && !subscriptionRead) {
        // Thrown rather than returned: `@better-auth/mcp` renders it as RFC
        // 6750's `insufficient_scope`, with the missing scope in the header.
        throw insufficientScope(needed);
      }
      return serve(deps, request, body, {
        workspaceId,
        needed,
        scopes,
        writeEnabled: scopes.includes('write'),
        adminEnabled: scopes.includes('admin'),
        /*
         * The whole reason this endpoint speaks OAuth rather than API keys:
         * every write it makes is attributed to the person who authorised the
         * agent — in `links.created_by_id`, and on the audit row — months
         * later, when somebody asks who merged two people.
         */
        actor: { type: 'user', id: userId, clientId: `oauth:${clientId}`, ...(via ? { via } : {}) },
        ...(consent.clientName ? { clientName: consent.clientName } : {}),
        grantId: consent.id,
        ...(claims.ocmgr_enterprise === true
          ? { grantGeneration: claims.ocmgr_grant_generation as number }
          : {}),
        resource,
        exploreAccess: async (required?: 'write') => {
          chargeExplore(deps.limiter, `user:${userId}`);
          const current = await liveGrant();
          const currentRole = await memberRole(auth, userId, workspaceId);
          const roleScopes = oauthScopesForRole(currentRole);
          const live = claimScopes(claims).filter(
            (s) => roleScopes.includes(s as McpScope) && current?.scopes.includes(s),
          );
          if (
            current?.id !== consent.id ||
            !live.includes(required ?? 'read') ||
            (typeof claims.exp === 'number' && claims.exp * 1000 <= Date.now())
          )
            throw new ToolAccessError(
              'FORBIDDEN',
              'Explore requires live read consent and membership',
            );
          return { adminEnabled: live.includes('admin'), writeEnabled: live.includes('write') };
        },
      });
    })(c.req.raw);
    // A token that did not verify is a failed authentication, and is charged
    // where every other failed authentication in this process is charged.
    if (verified.status === 401) charge(anonymous);
    return verified;
  });

  return app;
}

/**
 * Build the server, answer one message, and take it down again.
 *
 * The billing gate is here rather than in either credential's branch on
 * purpose: this is the one function both of them reach, so a third credential
 * added later cannot arrive with a plan check somebody forgot to copy.
 */
function serve(...args: Parameters<typeof serveInternal>): Promise<Response> {
  const { actor, clientName } = args[3];
  return withAuditAttribution(
    {
      via: actor.via,
      client:
        actor.type === 'user' && actor.clientId
          ? { id: actor.clientId, ...(clientName ? { name: clientName } : {}) }
          : undefined,
    },
    () => serveInternal(...args),
  );
}
async function serveInternal(
  deps: McpRouterOptions,
  request: Request,
  body: unknown,
  ctx: {
    workspaceId: string;
    /** The widest scope this request needs; `write` is what the plan gates. */
    needed: McpScope | null;
    scopes: readonly string[];
    writeEnabled: boolean;
    adminEnabled: boolean;
    clientName?: string;
    actor: { type: 'api' | 'user'; id: string; clientId?: string; via?: Record<string, unknown> };
    exploreAccess: (
      required?: 'write',
    ) => Promise<{ adminEnabled: boolean; writeEnabled: boolean }>;
    grantId?: string;
    grantGeneration?: number;
    resource?: string;
  },
): Promise<Response> {
  const headerError = hostedHeaderError(request, body);
  if (headerError) return headerError;
  /*
   * A lapsed subscription, as this transport says it (ADR 0018).
   *
   * Only for a request that writes: reading, searching and exporting are never
   * gated, here or anywhere. 402 rather than a tool error, for the same reason
   * the scope step-up is an HTTP status — an exception thrown inside a handler
   * becomes a tool result a client cannot branch on — and carrying the plan's
   * own sentence, so an agent reads "the subscription ended" rather than "not
   * permitted", which is what the write *switch* means and would send it
   * looking for the wrong fix.
   *
   * Reached only once a credential has resolved, so it is never an
   * unauthenticated oracle for whether a workspace is paying.
   */
  if (deps.planGate !== undefined && ctx.needed === 'write' && !exemptToolCall(body)) {
    const access = await deps.planGate.access(ctx.workspaceId);
    if (!access.writes) {
      const error = paymentRequired(access);
      return jsonRpc(402, `${error.message} ${error.hint ?? ''}`.trim());
    }
  }
  // July clients can skip initialize entirely. Both handshakes need the
  // workspace name and the caller's agent privacy instructions.
  const workspace =
    typeof body === 'object' &&
    body !== null &&
    'method' in body &&
    (body.method === 'initialize' || body.method === 'server/discover')
      ? await deps.db.tenant(ctx.workspaceId, (tx) => getWorkspaceIdentity(tx, deps.publicUrl))
      : undefined;
  const auth = deps.auth;
  // One read of the agent privacy mode per request, shared by the
  // initialization instructions and the tool call (ADR 0047).
  const agentPrivacy: AgentPrivacyCache = {};
  if (workspace) agentPrivacy.mode = deps.db.tenant(ctx.workspaceId, agentPrivacyMode);
  const createWorkspace = deps.createWorkspace;
  const creatorUserId = ctx.actor.type === 'user' ? ctx.actor.id : undefined;
  const server = createMcpServer(
    directContext({
      agentChannel: true,
      agentPrivacy,
      exploreAccess: ctx.exploreAccess,
      credentialEnv: deps.credentialEnv ?? {},
      publicUrl: deps.publicUrl,
      db: deps.db,
      workspaceId: ctx.workspaceId,
      ...(createWorkspace && creatorUserId
        ? {
            createWorkspace: (input: import('@ocmgr/core').WorkspaceCreation) =>
              createWorkspace({
                ...input,
                fromWorkspaceId: ctx.workspaceId,
                creatorUserId,
                addOwnerMember: true,
              }),
          }
        : {}),
      ...(auth === undefined
        ? {}
        : {
            apiKeyCreatorEmails: (ids: string[]) => emailsForUsers(auth, ids),
            noteMentions: authNoteMentions(auth, ctx.workspaceId),
            ...feedbackNotifyOption(auth.mailer, {
              to: process.env.OCMGR_FEEDBACK_EMAIL,
              publicUrl: deps.publicUrl,
              sender: (userId, workspaceId) => workspaceMemberContact(auth, workspaceId, userId),
            }),
            auditActorNames: (ids: string[]) =>
              auditActorNames(
                auth,
                ctx.workspaceId,
                ids,
                ctx.actor.type === 'user' ? ctx.actor.id : undefined,
              ),
            scimAccess: scimAccess(auth, {
              workspaceId: ctx.workspaceId,
              ...(ctx.actor.type === 'user' && ctx.actor.id ? { userId: ctx.actor.id } : {}),
            }),
            enterpriseClientAccess: (dryRun: boolean) =>
              enterpriseClientAccess(auth, deps.db, {
                workspaceId: ctx.workspaceId,
                dryRun,
                hosted: true,
                ...(ctx.actor.type === 'user' && ctx.actor.id ? { userId: ctx.actor.id } : {}),
              }),
            trustedIssuerAccess: (dryRun: boolean) =>
              trustedIssuerAccess(auth, deps.db, {
                workspaceId: ctx.workspaceId,
                dryRun,
                ...(ctx.actor.type === 'user' && ctx.actor.id ? { userId: ctx.actor.id } : {}),
              }),
            ssoAccess: ssoAccess(auth, {
              workspaceId: ctx.workspaceId,
              ...(ctx.actor.type === 'user' && ctx.actor.id ? { userId: ctx.actor.id } : {}),
            }),
            workspaceAccess: workspaceAccess(
              auth,
              {
                workspaceId: ctx.workspaceId,
                admin: ctx.adminEnabled,
                ...(ctx.actor.type === 'user' && ctx.actor.id ? { viewerId: ctx.actor.id } : {}),
              },
              deps.db,
            ),
          }),
      writeEnabled: ctx.writeEnabled,
      adminEnabled: ctx.adminEnabled,
      actor: ctx.actor,
      // As on `/v1`: `workspace_stats.billing` reports whether anything is
      // enforcing the plan, not only what the plan says (ADR 0018).
      billingMode: deps.billing === undefined ? 'off' : 'polar',
      ...(deps.importRoot !== undefined ? { importRoot: deps.importRoot } : {}),
      ...(deps.exportDir !== undefined ? { exportDir: deps.exportDir } : {}),
      ...(deps.inlineExportBytes !== undefined
        ? { inlineExportBytes: deps.inlineExportBytes }
        : {}),
      ...(deps.enqueueInbound === undefined
        ? {}
        : { enqueueInbound: deps.enqueueInbound.bind(undefined, ctx.workspaceId) }),
      ...(deps.enqueueBackfill === undefined
        ? {}
        : { enqueueBackfill: deps.enqueueBackfill.bind(undefined, ctx.workspaceId) }),
      ...(deps.enqueueLinkIcons === undefined
        ? {}
        : { enqueueLinkIcons: deps.enqueueLinkIcons.bind(undefined, ctx.workspaceId) }),
      ...(deps.enqueueSegmentRefresh === undefined
        ? {}
        : {
            enqueueSegmentRefresh: deps.enqueueSegmentRefresh.bind(undefined, ctx.workspaceId),
          }),
      ...(deps.enqueueSinkBackfill === undefined
        ? {}
        : { enqueueSinkBackfill: deps.enqueueSinkBackfill }),
      ...(deps.dbStatements ? { dbStatements: deps.dbStatements } : {}),
      ...(deps.queueOps !== undefined ? { queueOps: deps.queueOps } : {}),
      // Same as `/v1`: without this, every destination tool over the hosted
      // endpoint would answer "Event delivery is not configured" even when
      // the instance has Outpost configured.
      ...(deps.eventsClient !== undefined ? { eventsClient: deps.eventsClient } : {}),
      // Same as `/v1`: an agent's merge changes who a posted card is about.
      ...(deps.activityTagged
        ? {
            activityTagged: (id: string) =>
              deps.activityTagged?.(ctx.workspaceId, id) ?? Promise.resolve(),
          }
        : {}),
      ...(deps.relabel !== undefined
        ? {
            relabel: (ids: readonly string[]) =>
              deps.relabel?.(ctx.workspaceId, ids) ?? Promise.resolve(),
          }
        : {}),
    }),
    {
      ...(agentPrivacy.mode ? { agentPrivacy: await agentPrivacy.mode } : {}),
      hostedScopes: ctx.scopes,
      ...(workspace ? { workspaceName: workspace.workspaceName } : {}),
      version: VERSION,
      toolListMode: parseToolListMode(new URL(request.url).searchParams.get('tools') ?? undefined),
      hostedEvents: {
        publicUrl: deps.publicUrl,
        run: (fn) => deps.db.tenant(ctx.workspaceId, fn),
        workspaceId: ctx.workspaceId,
        principal: {
          principal: `${ctx.actor.type}:${ctx.actor.id}`,
          ...(ctx.actor.clientId ? { clientId: ctx.actor.clientId } : {}),
          ...(ctx.grantId ? { grantId: ctx.grantId } : {}),
          ...(ctx.grantGeneration === undefined ? {} : { grantGeneration: ctx.grantGeneration }),
          ...(ctx.resource ? { resource: ctx.resource } : {}),
        },
        client: deps.eventsClient?.() ?? null,
      },
      // The caller gets a generic sentence for a bug; the operator's log gets
      // its class, codes and frames, never its message.
      onToolFailure: (tool, error) => {
        const { message: _message, ...summary } = failureSummary(error);
        if (summary.code === 'INTERNAL' || summary.code === 'DATABASE')
          deps.requestLog?.('mcp tool failed', { tool, ...summary, trace_id: activeTraceId() });
      },
    },
  );
  /*
   * `sessionIdGenerator` is omitted rather than set to `undefined`, which is
   * the same thing to the transport ("stateless") and not the same thing to
   * `exactOptionalPropertyTypes`.
   */
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport);
    // `parsedBody`, because the body was already read to decide the scope; the
    // transport would otherwise try to read a stream that is already consumed.
    return await hostedProtocolResponse(
      request,
      await transport.handleRequest(hostedProtocolRequest(request), { parsedBody: body }),
      body && typeof body === 'object' && typeof (body as { method?: unknown }).method === 'string'
        ? (body as { method: string }).method
        : undefined,
    );
  } finally {
    await server.close().catch(() => undefined);
  }
}

/**
 * Whether the tool a message calls is one whose `/v1` address the gate exempts.
 *
 * The same answer as `exemptFromGate` gives that tool's route, so one plan
 * cannot mean two things on two surfaces: revoking a key (`revoke_api_key`,
 * `DELETE /v1/api-keys/{id}`) works whatever the plan says on `/v1`, and must
 * here too — a leaked credential is not something a lapsed invoice should
 * keep alive.
 */
export function exemptToolCall(body: unknown): boolean {
  const tool = calledTool(body);
  const route = tool === null ? undefined : TOOLS_BY_NAME.get(tool)?.route;
  if (route === undefined) return false;
  const [method, path] = route.split(' ');
  return method !== undefined && path !== undefined && exemptFromGate(method, path);
}

/** A JSON-RPC error response with no `WWW-Authenticate`. */
export const jsonRpc = (
  status: number,
  message: string,
  headers: Record<string, string> = {},
  code = -32000,
): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** `https://host/mcp/<ws>` → `https://host/.well-known/oauth-protected-resource/mcp/<ws>`. */
export function resourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/$/, '')}`;
}

/**
 * The 401 that starts the flow, for the two cases the token guard never sees:
 * an API key that did not resolve, and an instance with no authorization
 * server at all. It carries the same RFC 9728 pointer the guard's own
 * challenges do, because a client that gets here must still be able to find
 * out where to authorise.
 */
export const challenge401 = (resource: string, message: string): Response =>
  jsonRpc(401, message, {
    'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl(resource)}", scope="read write"`,
  });

/** RFC 6750 `insufficient_scope`, for the API-key branch the guard never sees. */
export const challenge403 = (resource: string, scope: string): Response =>
  jsonRpc(403, `this tool needs the "${scope}" scope`, {
    'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl(resource)}"`,
  });

// Only protocol vocabulary is logged. Unrecognized method/client strings can
// contain credentials or personal data, so classify them rather than echoing.
const MCP_LOG_METHODS = new Set([
  'initialize',
  'server/discover',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'events/list',
  'events/poll',
  'events/stream',
  'events/subscribe',
  'events/unsubscribe',
]);
const MCP_LOG_CLIENTS = new Set([
  'ChatGPT',
  'Claude',
  'Claude Code',
  'claude-code',
  'Cursor',
  'Codex',
  'OpenAI',
]);
/** Pass the body through unchanged, reporting its byte count when it ends. */
export function countedResponse(res: Response, done: (bytes: number) => void): Response {
  if (res.body === null) {
    done(0);
    return res;
  }
  let bytes = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      done(bytes);
    },
  });
  return new Response(res.body.pipeThrough(counter), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

export function mcpRequestLogFields(body: unknown, request: Request): Record<string, unknown> {
  const message =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const method =
    typeof message.method === 'string' && MCP_LOG_METHODS.has(message.method)
      ? message.method
      : 'unknown';
  const version = request.headers.get('mcp-protocol-version');
  const fields: Record<string, unknown> = {
    ...(activeTraceId() ? { trace_id: activeTraceId() } : {}),
    level: 'info',
    method,
    protocol_version: version && /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : null,
  };
  if (method === 'initialize' || method === 'server/discover') {
    // 2026-07-28 moves clientInfo from initialize's params into per-request _meta.
    const params = message.params as
      | {
          clientInfo?: { name?: unknown };
          _meta?: { 'io.modelcontextprotocol/clientInfo'?: { name?: unknown } };
        }
      | undefined;
    const name =
      params?.clientInfo?.name ?? params?._meta?.['io.modelcontextprotocol/clientInfo']?.name;
    fields.client_name = typeof name === 'string' && MCP_LOG_CLIENTS.has(name) ? name : 'other';
  }
  return fields;
}
