import { POSTHOG_CLIENT_PATH, posthogClientMetadata } from '@ocmgr/connector-oauth';
import { maskEmailsIn } from '@ocmgr/core';
import { agentPrivacyMode } from '@ocmgr/engine';
import { errorClasses, reconcileMcpSubscriptions } from '@ocmgr/events';
import { activeTraceId, recordHttpRequest, withSpan } from '@ocmgr/telemetry';
import { githubRecoveryMiddleware, githubRecoveryNotifier } from './github-recovery.js';
import { isIngressPath, recordIngressRefusal, webhookIngress } from './rate-limit.js';
import { VERSION } from './version.js';
/**
 * The ocmgr HTTP process.
 *
 * HTTP surfaces, one principal resolver, one error renderer:
 *
 * - `/healthz` — unauthenticated. The process, and `select 1`; `?deep=1` adds
 *   the queue — and Outpost's own health, reported rather than paged on, since
 *   an unreachable Outpost means events wait in `outbound_events` rather than
 *   anything being lost — and is the only thing here that answers 503 for a
 *   reason other than the database being gone; `?whoami=1` says who this process thinks the
 *   caller is, which is how `doctor` checks the trusted-proxy setting against
 *   the proxy that is actually in front (ADR 0024).
 * - `/auth/*` — Better Auth: magic link, GitHub and Slack sign-in, workspaces
 *   as organisations. Present only when this process was given an auth
 *   instance; a headless deployment has no sign-in surface at all.
 * - `/openapi.json` — unauthenticated. Generated from the Zod schemas.
 * - `/v1/*` — the native API, mounted from the MCP tool list.
 * - `/community/v1/*` — Common Room's Core API v1 (ADR 0022), which is where a
 *   customer's existing Zapier, Segment or backend push lands unchanged.
 * - `/api/v2/*` — Common Room's API v2, partially: the reads a community
 *   identity graph can answer, and `501 {reason, docs}` for the enrichment
 *   products it will not pretend to sell.
 * - `/webhooks/control/*` — signed messages from the hosted control plane, only
 *   on a hosted instance. A self-host install mounts none of them and has no
 *   gate on any write.
 *
 * The compat routes render failures in Common Room's shapes and ours render
 * them in ours; both come from the same thrown error, so the two surfaces
 * cannot disagree about what happened, only about how to phrase it.
 */

import { createMcpGuard, publicUrlOriginProblem } from '@ocmgr/auth';
import { connectorForConnection, credentialsFor } from '@ocmgr/connectors';
import { isApiKeyToken } from '@ocmgr/db';
import {
  auditErasureRefusal,
  commonRoomClientMetadata,
  enrichmentMcpClientMetadata,
  failureSummary,
  gatewayMcpClientMetadata,
  MemberErasedError,
} from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { mountAuth } from './auth-mount.js';
import { browserPagePolicy, noindexHtml } from './browser-page.js';
import { privateCompatWrite } from './compat/privacy.js';
import { communityV1Router } from './compat/router.js';
import { connectRouter } from './connect.js';
import { mountConsent } from './consent.js';
import { controlAppTenantsRouter } from './control-app-tenants.js';
import { controlHostingRouter } from './control-hosting.js';
import { controlSignInRouter } from './control-sign-in.js';
import { controlSsoDomainsRouter } from './control-sso-domains.js';
import { ApiError, retryAfterSeconds, toApiError } from './errors.js';
import { gatewayRouter } from './gateway.js';
import { hostingGate, paymentRequired, refuseLapsedWrites } from './hosting-gate.js';
import { inboundWebhookRouter, safeRequestPath } from './inbound-webhooks.js';
import {
  LinkRedirector,
  linkHostDispatch,
  linkLogPath,
  mountInstanceLinks,
} from './link-redirect.js';
import { manifestConnectRouter } from './manifest-connect.js';
import { mcpRouter } from './mcp.js';
import { nativeWebhookRouter } from './native-webhooks.js';
import { type OpenApiOptions, openApiDocument } from './openapi.js';
import { type ApiEnv, actorFor, authenticate, rateLimited } from './principal.js';
import { anonymousBucket, RateLimiter, rateLimitHeaders } from './rate-limit.js';
import { mountWebUi } from './static.js';
import { clientIp, clientProto, TRUST_NOTHING, trustedProxy } from './trusted-proxy.js';
import type { ServerDeps } from './types.js';
import { v1Router } from './v1/router.js';
import { V2_DOCS, V2Error, V2NotImplemented } from './v2/envelope.js';
import { apiV2Router } from './v2/router.js';
import { mountWellKnown } from './well-known.js';

export const DEEP_HEALTH_CACHE_MS = 5_000;
export const DEEP_HEALTH_CHECK_BUDGET_MS = 8_000;

class HealthCheckTimeout extends Error {}

async function healthCheck<T>(
  check: (signal: AbortSignal) => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return {
      status: 'fulfilled',
      value: await Promise.race([
        Promise.resolve().then(() => check(controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new HealthCheckTimeout();
            reject(error);
            controller.abort(error);
          }, DEEP_HEALTH_CHECK_BUDGET_MS);
        }),
      ]),
    };
  } catch (reason) {
    return { status: 'rejected', reason };
  } finally {
    clearTimeout(timer);
  }
}

export interface AppOptions extends ServerDeps {
  /** Process-local readiness, withdrawn before shutdown starts. */
  isDraining?: () => boolean;
  /**
   * `apps/web/dist`: the built SPA, served from this same origin (ADR 0013).
   * Omit it, or point it at a directory with no `index.html`, and the process
   * is the API alone.
   */
  webRoot?: string;
  /** Send `X-Robots-Tag: noindex` with the web UI's pages (`noindexFromEnv`). */
  noindex?: boolean;
  openApi?: OpenApiOptions;
  /** Shared so tests can drive it; created per app otherwise. */
  limiter?: RateLimiter;
}

/** Common Room's 429 body. The compat router promises it; ours may use it too. */
export interface CommonRoomRateLimitBody {
  reason: string;
  rateLimit: {
    intervalLimit: number;
    intervalRemaining: number;
    intervalResetSeconds: number;
    waitMs: number;
  };
}

export function createApp(options: AppOptions): Hono<ApiEnv> {
  const originProblem = publicUrlOriginProblem(publicUrl(options));
  if (originProblem !== null) throw new Error(originProblem);
  const limiter = options.limiter ?? new RateLimiter(options.rateLimit);
  const app = new Hono<ApiEnv>();
  /*
   * Tracked links (ADR 0046): one redirector per process, holding the
   * resolution cache, the redirect-side limits and the dropped-click counter
   * `/healthz?deep=1` reports. Inert while `OCMGR_LINKS` is off.
   */
  const links = new LinkRedirector({
    db: options.db,
    ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
    ...(options.requestLog !== undefined ? { requestLog: options.requestLog } : {}),
  });

  /*
   * Who is calling, decided once, before anything reads a header for itself
   * (ADR 0024). Everything downstream — the unauthenticated rate-limit bucket,
   * the sign-in budget, the request log's `client_ip` — asks this middleware
   * rather than the request, so one request cannot be two different callers to
   * two different parts of the process.
   *
   * First in the chain, ahead of the request log, because the log line names
   * the client it resolved.
   */
  app.use('*', trustedProxy(options.trustProxy ?? TRUST_NOTHING));

  /**
   * A request id on every request and every response, and one log line per
   * request carrying it.
   *
   * What is *not* in the line is the point: no `Authorization` header, no
   * token, no request or response body. `req_id` and `ws_id`, plus the
   * method, the path template and the status, are enough to find a request in a support thread
   * without any of it being personal data. An inbound `x-request-id` is echoed
   * so a proxy's id and ours are the same string, and truncated because it is a
   * header a stranger controls and it ends up in a log file.
   */
  app.use('*', async (c, next) =>
    withSpan(
      'HTTP',
      'SERVER',
      { 'http.request.method': c.req.method },
      async (span) => {
        const inbound = c.req.header('x-request-id');
        const requestId =
          inbound !== undefined && /^[\w.:-]{1,64}$/.test(inbound) ? inbound : crypto.randomUUID();
        c.set('requestId', requestId);
        c.header('x-request-id', requestId);
        c.header('X-OCMGR-Version', VERSION);
        const startedAt = Date.now();
        const line = (status: number) => {
          const route =
            c.get('metricRoute') ??
            (c.req.routePath && c.req.routePath !== '*' ? c.req.routePath : 'unmatched');
          span.setAttribute('http.route', route);
          span.setAttribute('http.response.status_code', status);
          // OTel HTTP server semantics: a 4xx is the caller's error, not ours, so it
          // keeps its status code but does not force the tail sampler to keep it.
          if (status >= 500) span.recordErrorClass('INTERNAL');
          const workspace = c.get('principal')?.workspaceId;
          if (workspace) span.setAttribute('ws_id', workspace);
          recordHttpRequest({
            route,
            method: c.req.method,
            status,
            seconds: (Date.now() - startedAt) / 1000,
          });
          const principal = c.get('principal');
          // A link redirect is a stranger's click: no address, and no recipient
          // token in the path, because together they say who opened what. By prefix as
          // well as by route: `/l/<slug>/<token>/` matches no route and is the same URL.
          const link = c.get('linkRequest') === true || c.req.path.startsWith('/l/');
          options.requestLog?.('request', {
            ...(activeTraceId() ? { trace_id: activeTraceId() } : {}),
            req_id: requestId,
            route,
            method: c.req.method,
            path: link ? linkLogPath(logPath(c.req.path)) : logPath(c.req.path),
            status,
            /*
             * The caller's address, when `OCMGR_TRUST_PROXY` lets this
             * process name one honestly (ADR 0024). It is `null` rather than a
             * guess when no proxy is trusted or the chain does not match what the
             * operator described — and it is here at all because an instance whose
             * sign-in page is being hammered is undiagnosable without it.
             */
            ...(link ? {} : { client_ip: clientIp(c) }),
            ...(clientProto(c) === null ? {} : { client_proto: clientProto(c) }),
            /*
             * Who, never what they presented. A key is named by its id; a person
             * by their user id rather than their address, because a log line is
             * the one place personal data accumulates without anybody deciding it
             * should.
             */
            ...(principal === undefined
              ? {}
              : principal.kind === 'api_key'
                ? { ws_id: principal.workspaceId, key_id: principal.keyId }
                : principal.kind === 'oauth'
                  ? {
                      ws_id: principal.workspaceId,
                      user_id: principal.userId,
                      // Which connector is acting, so "Claude.ai did this" is
                      // answerable from a log line. A client id is a URL or a
                      // minted string; neither is personal data.
                      client_id: principal.clientId,
                    }
                  : { ws_id: principal.workspaceId, user_id: principal.userId }),
            ms: Date.now() - startedAt,
          });
        };
        try {
          await next();
        } catch (err) {
          // `onError` has not run yet, so the status it will choose comes from the
          // same classifier it uses rather than from a response that does not exist.
          line(rateLimited(err) !== null ? 429 : toApiError(err).status);
          throw err;
        }
        line(c.res.status);
      },
      { root: true },
    ),
  );

  app.use('*', browserPagePolicy());

  /*
   * A link domain (a pool host, or a workspace's custom host) serves links and
   * nothing else of the app, so it is answered here, before any router, the
   * sign-in page or the SPA can see the request (ADR 0046).
   */
  app.use('*', linkHostDispatch(links));
  mountInstanceLinks(app, links);

  // Tracked links above have their own crawler policy.
  if (options.noindex) app.use('*', noindexHtml());

  /**
   * One renderer for everything thrown anywhere. `/community/v1` gets Common
   * Room's shapes — a `{reason, docs}` for a bad request, their `rateLimit`
   * object for a 429 — because a client written against their API reads those
   * fields; every other path gets `{error: {code, message, hint}}`.
   */
  app.onError(async (err, c) => {
    // A refusal is only reachable after authentication, but the renderer must
    // not become the failure: no principal, no row, and the writer never throws.
    const principal = err instanceof MemberErasedError ? c.get('principal') : undefined;
    if (err instanceof MemberErasedError && principal !== undefined) {
      await auditErasureRefusal((fn) => options.db.tenant(principal.workspaceId, fn), err, {
        actor: actorFor(principal),
        // The client marker is descriptive only; the authenticated principal is
        // always the actor. Never record a raw path (compat paths can hold PII).
        surface:
          c.req.header('x-ocmgr-client') === 'zapier'
            ? 'zapier'
            : c.req.path.startsWith('/community/v1') || c.req.path.startsWith('/api/v2')
              ? 'compat'
              : 'rest',
        path: `${c.req.method} ${c.req.routePath}`,
        dryRun: c.get('dryRun') === true,
      });
    }
    const compat = c.req.path.startsWith('/community/v1');
    const v2 = c.req.path.startsWith('/api/v2');
    const limit = rateLimited(err);
    if (limit !== null) {
      if (isIngressPath(c.req.path) && err instanceof Error) recordIngressRefusal(err);
      if (compat) {
        const body: CommonRoomRateLimitBody = {
          reason: 'rate-limited',
          rateLimit: {
            intervalLimit: limit.limit,
            intervalRemaining: limit.remaining,
            intervalResetSeconds: limit.intervalResetSeconds,
            waitMs: limit.waitMs,
          },
        };
        return c.json(body, 429);
      }
      if (v2) {
        // Their v2 rate-limit body is the same object their v1 one is.
        const body: CommonRoomRateLimitBody = {
          reason: 'rate-limited',
          rateLimit: {
            intervalLimit: limit.limit,
            intervalRemaining: limit.remaining,
            intervalResetSeconds: limit.intervalResetSeconds,
            waitMs: limit.waitMs,
          },
        };
        return c.json(body, 429);
      }
      return c.json(
        new ApiError(
          'RATE_LIMITED',
          `rate limit exceeded: ${limit.limit} requests per ${limit.intervalResetSeconds}s`,
          `Retry in ${limit.waitMs}ms.`,
          {
            intervalLimit: limit.limit,
            intervalRemaining: limit.remaining,
            intervalResetSeconds: limit.intervalResetSeconds,
            waitMs: limit.waitMs,
          },
        ).body,
        429,
      );
    }
    const api = toApiError(err);
    if (api.status === 429 && isIngressPath(c.req.path) && err instanceof Error)
      recordIngressRefusal(err);
    // A 429 that came from a *capability* rather than from the request budget:
    // one rule's test-message cooldown. Same header, because a client that
    // already backs off on `Retry-After` should not need to learn a second way.
    const retryAfter = retryAfterSeconds(api);
    if (retryAfter !== undefined) c.header('Retry-After', String(retryAfter));
    if (api.code === 'INTERNAL' || api.code === 'DATABASE') {
      // Unknown errors may embed SQL parameters, headers or provider secrets.
      // Keep correlation, the class, the SQLSTATE and the stack frames — never
      // the message itself — so a bug still leaves a trace.
      const requestId = c.get('requestId');
      const { message: _message, ...summary } = failureSummary(err);
      const route =
        c.get('metricRoute') ??
        (c.req.routePath && c.req.routePath !== '*' ? c.req.routePath : 'unmatched');
      const diagnostic = {
        ...(activeTraceId() ? { trace_id: activeTraceId() } : {}),
        req_id: requestId,
        method: c.req.method,
        route,
        ...summary,
        code: api.code,
        message: api.message,
      };
      if (options.requestLog !== undefined) options.requestLog('unhandled', diagnostic);
      else console.error('[ocmgr] unhandled', diagnostic);
    }
    const compatMode = c.get('compatAgentPrivacy');
    const compatMessage =
      compatMode === 'pseudonymous'
        ? 'The compatibility request failed.'
        : compatMode === 'masked'
          ? maskEmailsIn(api.message)
          : api.message;
    if (compat) {
      // Their `InvalidRequest` shape: a reason and a link to the docs. Their
      // reason vocabulary has nothing for an erasure, so the one refusal a
      // client must never retry carries /v1's structured marker beside it —
      // an extra key their clients ignore, and what the Zapier app reads
      // instead of matching the sentence.
      return c.json(
        {
          reason: compatReason(api),
          message: compatMessage,
          docs: COMPAT_DOCS,
          ...(err instanceof MemberErasedError
            ? { details: { erasedMemberId: err.memberId, erasedAt: err.erasedAt } }
            : {}),
        },
        api.status,
      );
    }
    if (v2) {
      /**
       * Their v2 schema has no error code for unsupported operations.
       * Keep the 501 distinct from a bad request, as on `/community/v1`.
       */
      if (err instanceof V2NotImplemented) {
        return c.json(
          { success: false, reason: 'not-implemented', message: compatMessage, docs: V2_DOCS },
          501,
        );
      }
      // The notification hook requires a top-level message even when JSON
      // decoding fails. Keep the nested error for existing v2 clients.
      const notificationError =
        api.status === 400 && c.req.method === 'POST' && c.req.path === '/api/v2/data-available';
      return c.json(
        {
          success: false,
          ...(notificationError ? { message: compatMessage } : {}),
          error: {
            code: err instanceof V2Error ? err.v2Code : v2CodeFor(api),
            message: compatMessage,
          },
        },
        api.status,
      );
    }
    return c.json(api.body, api.status);
  });

  app.notFound((c) => {
    c.set('metricRoute', 'unmatched');
    throw new ApiError(
      'NOT_FOUND',
      `no route ${c.req.method} ${safeRequestPath(c.req.path)}`,
      'GET /openapi.json lists every route on /v1; see https://ocmgr.com/docs/agents/common-room-api for compatibility routes.',
    );
  });

  /**
   * Liveness and the one dependency that matters. It does not authenticate:
   * a health check that needs a credential is a health check that stops working
   * the day the credential is rotated.
   */
  const clientDiagnostics = (c: Context<ApiEnv>) => ({
    ip: clientIp(c),
    proto: clientProto(c),
    forwardedHops: (c.req.header('x-forwarded-for') ?? '').split(',').filter((s) => s.trim() !== '')
      .length,
    trustProxy: (options.trustProxy ?? TRUST_NOTHING).kind,
  });
  const healthSnapshot = async (c: Context<ApiEnv>) => {
    if (options.isDraining?.()) return c.json({ status: 'draining', version: VERSION }, 503);
    const startedAt = Date.now();
    try {
      await options.db.keyResolution((tx) => tx.execute(sql`select 1`));
    } catch (err) {
      // The reason goes to the log, not to the body. This endpoint is
      // unauthenticated and reachable by anyone who can reach the port, and a
      // driver's message names the host, the port and the role it tried.
      options.requestLog?.('healthz database unreachable', {
        req_id: c.get('requestId'),
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ status: 'error', database: 'unreachable', version: VERSION }, 503);
    }
    const base = {
      version: VERSION,
      status: 'ok',
      database: 'ok',
      latencyMs: Date.now() - startedAt,
    };
    /*
     * `?whoami=1` — what this process thinks of the request that just arrived
     * (ADR 0024). It is the only way to answer "is `OCMGR_TRUST_PROXY`
     * right", because the answer depends on what the proxy in front actually
     * appends, which no amount of reading configuration reveals; `doctor`'s
     * `trusted_proxy` check is a caller of exactly this, from outside, over the
     * public URL.
     *
     * Unauthenticated, like the rest of `/healthz`, and it tells the caller
     * nothing it did not already know: its own address, its own scheme, how
     * many entries were in its own forwarded header, and whether anything at
     * all is trusted. Not *which* addresses are trusted — that is this
     * deployment's topology rather than the caller's.
     */
    if (c.req.query('whoami') === '1') {
      return c.json({ ...base, client: clientDiagnostics(c) });
    }
    return c.json(base);
  };

  // Deep checks have independent deadlines and start together, including the
  // database probe. A slow optional delivery service never changes HTTP status:
  // events wait in the ledger until it recovers. No local worker is also healthy;
  // queue_failing is reported, while a stuck or unreadable queue still returns 503.
  const deepSnapshot = async (c: Context<ApiEnv>) => {
    const startedAt = Date.now();
    const logOutpost = (error: string) =>
      options.requestLog?.('healthz outpost failing', { req_id: c.get('requestId'), error });
    const [database, outpost, queue] = await Promise.all([
      healthCheck(() => options.db.keyResolution((tx) => tx.execute(sql`select 1`))),
      healthCheck(async (signal) => {
        const client = options.eventsClient?.() ?? null;
        // A deadline aborts the call too; that is logged once, below, as a timeout.
        return client?.health(signal, (error) => {
          if (!signal.aborted) logOutpost(error);
        });
      }),
      healthCheck(async () => options.queueHealth?.()),
    ]);
    const timedOutChecks = (['database', 'outpost', 'queue'] as const).filter((_, index) => {
      const result = [database, outpost, queue][index];
      return result?.status === 'rejected' && result.reason instanceof HealthCheckTimeout;
    });
    for (const [name, result] of [
      ['database', database],
      ['queue', queue],
    ] as const) {
      if (result.status === 'rejected')
        options.requestLog?.(`healthz ${name} unreadable`, {
          req_id: c.get('requestId'),
          error:
            result.reason instanceof HealthCheckTimeout
              ? 'timed out'
              : result.reason instanceof Error
                ? result.reason.message
                : String(result.reason),
        });
    }
    if (outpost.status === 'rejected')
      logOutpost(
        outpost.reason instanceof HealthCheckTimeout ? 'timed out' : errorClasses(outpost.reason),
      );
    if (database.status === 'rejected')
      return c.json({ status: 'error', database: 'unreachable', version: VERSION }, 503);
    const queueFailed =
      queue.status === 'rejected' ||
      (queue.value !== undefined &&
        queue.value.status !== 'ok' &&
        queue.value.status !== 'queue_failing');
    return c.json(
      {
        version: VERSION,
        status: queue.status === 'rejected' ? 'queue_stuck' : 'ok',
        database: 'ok',
        latencyMs: Date.now() - startedAt,
        ...(timedOutChecks.length ? { timedOutChecks } : {}),
        ...(outpost.status === 'rejected'
          ? {
              outpost: {
                ok: false,
                detail: outpost.reason instanceof HealthCheckTimeout ? 'timed out' : 'unavailable',
              },
            }
          : outpost.value
            ? { outpost: outpost.value }
            : {}),
        ...(links.settings().enabled ? { links: links.snapshot() } : {}),
        queue: queue.status === 'rejected' ? 'unreadable' : (queue.value ?? 'not in this process'),
      },
      queueFailed ? 503 : 200,
    );
  };
  let deepHealth: { expiresAt: number; response: Response } | undefined;
  let pendingHealth: Promise<Response> | undefined;
  app.get('/healthz', async (c) => {
    if (options.isDraining?.()) return c.json({ status: 'draining', version: VERSION }, 503);
    if (c.req.query('deep') !== '1') return healthSnapshot(c);
    const verdict = limiter.take(anonymousBucket(clientIp(c)));
    for (const [name, value] of Object.entries(rateLimitHeaders(verdict))) c.header(name, value);
    if (!verdict.allowed)
      throw Object.assign(new Error('Health request rate limit exceeded'), {
        rateLimited: verdict,
      });
    // whoami contains request-specific client data and is never shared.
    if (c.req.query('whoami') === '1') {
      const response = await deepSnapshot(c);
      const body = (await response.json()) as Record<string, unknown>;
      if (body.database === 'unreachable') return c.json(body, 503);
      return c.json({ ...body, client: clientDiagnostics(c) }, response.status as 200 | 503);
    }
    const reply = (snapshot: Response) => {
      const response = snapshot.clone();
      return c.newResponse(response.body, response);
    };
    if (deepHealth && performance.now() < deepHealth.expiresAt) return reply(deepHealth.response);
    pendingHealth ??= deepSnapshot(c)
      .then((response) => {
        // Cache only the snapshot; middleware adds each caller's headers separately.
        const snapshot = new Response(response.body, {
          status: response.status,
          headers: { 'content-type': 'application/json; charset=UTF-8' },
        });
        deepHealth = { response: snapshot, expiresAt: performance.now() + DEEP_HEALTH_CACHE_MS };
        return snapshot;
      })
      .finally(() => {
        pendingHealth = undefined;
      });
    return reply(await pendingHealth);
  });

  const document = openApiDocument(options.openApi ?? {});
  app.get('/openapi.json', (c) => c.json(document));

  /**
   * One resolver, mounted three times. Building three would give each surface
   * its own `last_used_at` debounce map, so a client alternating between `/v1`
   * and `/community/v1` would write the timestamp once per surface per interval
   * and hold three copies of the same table.
   */
  const auth = authenticate({
    db: options.db,
    limiter,
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
  });

  /*
   * Before the `/v1` mounts and the static one, which reserves this prefix.
   * Sign-in attempts are charged to the same bucket a bad API key is charged
   * to; `auth-mount.ts` says why.
   */
  app.all('/demo', async (c, next) => {
    if (!options.auth) return c.notFound();
    await next();
  });
  if (options.auth !== undefined) {
    mountAuth(app, {
      db: options.db,
      auth: options.auth,
      webUi: options.webRoot !== undefined,
      ...(options.signInEmailRateLimit
        ? { signInEmailRateLimit: options.signInEmailRateLimit }
        : {}),
      reconcileSubscriptions: async (workspaceId) => {
        const client = options.eventsClient?.();
        if (client?.deleteMcpDestination)
          await reconcileMcpSubscriptions(
            (fn) => options.db.tenant(workspaceId, fn),
            workspaceId,
            client,
          );
      },
      limiter,
      publicUrl: publicUrl(options),
      ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
      ...(options.cellCookieDomain ? { cellCookieDomain: options.cellCookieDomain } : {}),
      ...(options.photos ? { photos: options.photos } : {}),
      // Logos follow the same switch: both are pictures fetched behind a page load.
      ...(options.photos
        ? {
            logos: {
              connectorFor: connectorForConnection,
              credentialsFor: (connector, stored) =>
                credentialsFor(connector, options.credentialEnv ?? {}, stored),
              ...(options.hosted === undefined ? {} : { hosted: options.hosted }),
              ...(options.photos.fetch ? { fetch: options.photos.fetch } : {}),
            },
          }
        : {}),
    });
  }

  /**
   * The agent surface (ADR 0009), in the order a client meets it: the
   * authorization server's metadata, the consent page it is redirected to, and
   * the resource itself.
   *
   * `/mcp/{workspace}` is mounted whether or not there is an authorization
   * server, because an API key reaches it either way, and a headless container that answers `/v1`
   * to a key should answer MCP to the same key. Without `options.auth` it says
   * so instead of pretending to have a login.
   */
  if (options.auth !== undefined) {
    mountWellKnown(app, { auth: options.auth });
    mountConsent(app, {
      auth: options.auth,
      publicUrl: publicUrl(options),
      db: options.db,
      ...(options.requestLog !== undefined ? { log: options.requestLog } : {}),
    });
  }
  // One gate for the whole process: one cached subscription state.
  const gate =
    options.hosted === true
      ? hostingGate({ db: options.db, cacheMs: options.hostingCacheMs })
      : undefined;

  app.route(
    '/',
    mcpRouter({
      ...options,
      limiter,
      publicUrl: publicUrl(options),
      ...(options.auth !== undefined ? { guard: createMcpGuard(options.auth) } : {}),
      // The fourth write surface. It is gated inside the router rather than in
      // front of it, because whether a POST here writes at all is the tool name
      // in its body (`mcp.ts`).
      ...(gate !== undefined ? { hostingGate: gate } : {}),
    }),
  );

  app.route(
    '/',
    gatewayRouter({
      ...options,
      limiter,
      publicUrl: publicUrl(options),
      ...(options.auth !== undefined ? { guard: createMcpGuard(options.auth) } : {}),
      ...(gate !== undefined ? { hostingGate: gate } : {}),
    }),
  );

  if (options.enqueueGithubRecovery) {
    const notify = githubRecoveryNotifier(options.enqueueGithubRecovery, {
      warn: () =>
        options.requestLog?.(
          'github: recovery marker unavailable; hourly recovery remains scheduled',
          {},
        ),
    });
    app.use('/webhooks/*', githubRecoveryMiddleware(notify));
  }
  const intakeIngress = webhookIngress(options.rateLimit);
  app.use('/webhooks/*', intakeIngress);
  app.post('/v1/sources/:id/push', intakeIngress);
  app.post('/community/v1/source/:id/user', intakeIngress);
  app.post('/community/v1/source/:id/activity', intakeIngress);
  if (gate !== undefined && options.controlSecret && options.hostingWriter)
    app.route(
      '/',
      controlHostingRouter({
        writer: options.hostingWriter,
        controlSecret: options.controlSecret,
        onChange: () => gate.reset(),
      }),
    );
  if (options.auth !== undefined && options.controlSecret) {
    app.route(
      '/',
      controlAppTenantsRouter({
        db: options.db,
        auth: options.auth,
        controlSecret: options.controlSecret,
      }),
    );
    app.route(
      '/',
      controlSsoDomainsRouter({ auth: options.auth, controlSecret: options.controlSecret }),
    );
    app.route(
      '/',
      controlSignInRouter({
        auth: options.auth,
        controlSecret: options.controlSecret,
        ...(options.requestLog ? { log: options.requestLog } : {}),
      }),
    );
  }

  app.route('/', inboundWebhookRouter(options));
  app.route('/', nativeWebhookRouter(options));
  app.get(POSTHOG_CLIENT_PATH, (c) => {
    const document = posthogClientMetadata(publicUrl(options));
    if (!document) return c.notFound();
    c.header('cache-control', 'public, max-age=300');
    return c.json(document);
  });
  app.get('/connect/gateway/client-metadata.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(
      gatewayMcpClientMetadata(options.publicUrl ?? options.auth?.publicUrl ?? 'http://localhost'),
    );
  });
  app.get('/connect/enrichment/client-metadata.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(
      enrichmentMcpClientMetadata(
        options.publicUrl ?? options.auth?.publicUrl ?? 'http://localhost',
      ),
    );
  });
  app.get('/connect/commonroom/client-metadata.json', (c) => {
    c.header('cache-control', 'public, max-age=300');
    return c.json(
      commonRoomClientMetadata(options.publicUrl ?? options.auth?.publicUrl ?? 'http://localhost'),
    );
  });
  app.use('/connect/*', auth);
  // These browser navigations spend OAuth state or change credentials, even on GET.
  if (gate)
    app.use('/connect/:kind/:action{start|callback|manifest|setup}', async (c, next) => {
      const principal = c.get('principal');
      if (principal?.kind === 'session' && (c.req.method === 'GET' || c.req.method === 'POST')) {
        const access = await gate.access(principal.workspaceId);
        if (!access.writes) {
          c.header('cache-control', 'no-store');
          c.header('referrer-policy', 'no-referrer');
          throw paymentRequired(access);
        }
      }
      await next();
    });
  app.route('/', manifestConnectRouter(options));
  app.route('/', connectRouter(options));
  app.use('/v1/*', auth);
  if (gate !== undefined) app.use('/v1/*', refuseLapsedWrites(gate));
  app.route('/v1', v1Router({ ...options, limiter, gate }));

  /*
   * The compatibility surfaces answer reads in Common Room's shapes, which the
   * agent projection cannot follow, so a non-standard agent key is refused on
   * reads. Writes stay open and their receipts follow the agent mode. A key minted
   * without --purpose in a non-standard workspace is an agent key, which is
   * what a Zapier push or a backend sync usually holds. Erasure
   * (DELETE /community/v1/user/{email}) is a write too, and is owed to a third
   * party whatever the key's purpose (ADR 0016).
   */
  const compatAgentPrivacy: import('hono').MiddlewareHandler<ApiEnv> = async (c, next) => {
    const principal = c.get('principal');
    const read = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (principal.kind === 'api_key' && principal.purpose === 'agent') {
      const mode = await options.db.tenant(principal.workspaceId, agentPrivacyMode);
      if (mode !== 'standard' && read)
        throw new ApiError(
          'FORBIDDEN',
          `Agent privacy is ${mode} in this workspace: this compatibility surface cannot follow it. Use an integration key.`,
        );
      if (mode !== 'standard') {
        c.set('compatAgentPrivacy', mode);
        await next();
        if (c.res.ok && c.res.body !== null) {
          c.res = await privateCompatWrite(c.res, mode, c.req.path.startsWith('/api/v2/'));
          c.res.headers.delete('content-length');
        }
        return;
      }
    }
    await next();
  };
  app.use('/community/v1/*', auth);
  app.use('/community/v1/*', compatAgentPrivacy);
  // The compatibility surface is where a customer's existing Zapier or backend
  // pushes land, so it is a write path and it is gated like one — with erasure
  // exempt, because a deletion request does not become optional when an invoice
  // goes unpaid (`hosting-gate.ts`).
  if (gate !== undefined) app.use('/community/v1/*', refuseLapsedWrites(gate));
  app.route('/community/v1', communityV1Router(options));

  app.use('/api/v2/*', auth);
  app.use('/api/v2/*', compatAgentPrivacy);
  if (gate !== undefined) app.use('/api/v2/*', refuseLapsedWrites(gate));
  app.route('/api/v2', apiV2Router(options));

  // Last, so every route above wins the match and a missing `/v1` route still
  // 404s as JSON. Silent when there is no build to serve.
  if (options.webRoot !== undefined)
    mountWebUi(app, { root: options.webRoot, publicUrl: publicUrl(options) });

  return app;
}

/**
 * The instance's own address, which every OAuth identifier is derived from.
 *
 * An authorization server cannot work this out from a request header: a
 * resource identifier that changed with the `Host` a caller sent would be a
 * token audience an attacker chooses. So a deployment that has not said what it
 * is reachable at gets `http://localhost`, which is what a checkout with no
 * configuration actually is — and which the loopback exemption in
 * `publicUrlProblem` allows, so local development works and nothing else
 * silently does.
 */
function publicUrl(options: AppOptions): string {
  return options.publicUrl ?? options.auth?.publicUrl ?? 'http://localhost';
}

/**
 * Omit invitation IDs, webhook secrets and personal addresses from request logs.
 * Common Room's `DELETE /community/v1/user/{email}` carries the address being
 * erased in the path itself.
 */
export function logPath(path: string): string {
  return (
    safeRequestPath(path)
      .replace(/^\/invitations\/.+$/, '/invitations/[redacted]')
      .replace(/^(\/community\/v1\/user)\/.+$/, '$1/[redacted]')
      /*
       * And any segment that is an API key: one pasted where its id belongs
       * (`DELETE /v1/api-keys/ocmgr_live_<id>_<secret>`) is refused 400, but
       * the whole secret would reach the request log without this check.
       */
      .split('/')
      .map((segment) => (isApiKeyToken(decodedSegment(segment)) ? '[redacted]' : segment))
      .join('/')
  );
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment).trim();
  } catch {
    return segment;
  }
}

export const COMPAT_DOCS = 'https://ocmgr.com/docs/agents/common-room-api';

/** Our error codes as their v2 `error.code`, for anything not raised as a `V2Error`. */
function v2CodeFor(err: ApiError): string {
  switch (err.code) {
    case 'USAGE':
    // Their v2 error vocabulary has no "too big", and `invalid_parameters` is
    // the closest true thing: the request as sent cannot be served.
    case 'PAYLOAD_TOO_LARGE':
    // Nor any word for a refused credential. Beside a 401, 402 or 403 their
    // `internal_server_error` tells a client to retry what cannot succeed.
    case 'UNAUTHENTICATED':
    case 'FORBIDDEN':
    case 'TWO_FACTOR_REQUIRED':
    case 'PAYMENT_REQUIRED':
      return 'invalid_parameters';
    case 'NOT_FOUND':
      return 'contact_not_found';
    case 'CONFLICT':
      return 'conflict';
    default:
      return 'internal_server_error';
  }
}

/** Our error codes as the `reason` strings a Common Room client would see. */
function compatReason(err: ApiError): string {
  switch (err.code) {
    case 'USAGE':
    // Same reasoning as v2: their `reason` vocabulary is closed and this is the
    // member of it that is true. The message says which limit was hit.
    case 'PAYLOAD_TOO_LARGE':
      return 'invalid-request-body';
    case 'UNAUTHENTICATED':
      return 'unauthorized';
    case 'FORBIDDEN':
      return 'forbidden';
    case 'NOT_FOUND':
      return 'not-found';
    case 'NOT_IMPLEMENTED':
      return 'not-implemented';
    /*
     * The hosting gate has no member in their closed vocabulary, and inventing
     * one would be a `reason` a client written against Common Room cannot
     * branch on either way. It falls through to `error`; the 402 status and the
     * message carry the fact, and `docs` points at the page that explains it.
     */
    default:
      return 'error';
  }
}
