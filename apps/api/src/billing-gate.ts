/**
 * The billing gate (ADR 0018): the middleware that turns a lapsed subscription
 * into a read-only workspace, and never into a lost one.
 *
 * It is a separate file from `principal.ts` on purpose. Authentication answers
 * "who is calling"; this answers "is this workspace paid up", which is a
 * different question with a different failure code and a different fix, and
 * running them together would make one middleware that returns 401, 403 and 402
 * for three unrelated reasons.
 *
 * What it does, in one paragraph. On `OCMGR_BILLING=off` — the default,
 * and every self-host install — it is not mounted at all, so there is no
 * per-request cost and no code path that can refuse anything. On `polar` it
 * refuses **writes** for a workspace whose plan has lapsed, with 402 and a
 * sentence naming the fix, and refuses nothing else: every GET, every export,
 * every search and the whole web UI keep working for as long as the instance
 * runs. Nothing is deleted for non-payment, ever.
 *
 * It is mounted on `/v1`, `/community/v1` and `/api/v2`. The fourth write
 * surface, `/mcp/{workspace}`, is not middleware-shaped — one POST carries the
 * tool name that decides whether it writes at all — so it asks the same
 * {@link PlanGate} itself, in `mcp.ts`, and answers the same 402. All four
 * share one gate and therefore one cached answer: "every write on every
 * surface" is a claim `workspace_stats.billing.writes` makes to agents, and it
 * has to be true of the surface the agents are actually on.
 *
 * It refuses **writes**, and "write" is the tool's own word for itself rather
 * than the HTTP method. `POST /v1/segments/preview` is a read that has to be a
 * POST — a filter is a tree of nested objects and there is no honest way to put
 * one in a query string — and a gate that read the method would answer
 * 402 to somebody previewing a filter on a lapsed workspace, which is the one
 * thing ADR 0018 says never happens. So the scope comes off `boundRoutes()`,
 * where every `/v1` address already declares it, and the gate refuses exactly
 * what the router would have demanded `write` for. See
 * {@link readScopedUnsafeRoutes}.
 *
 * Four things are exempt whatever the plan says, and each is exempt for a
 * reason rather than for convenience:
 *
 * - **`/v1/api-keys`.** Credentials are how somebody gets their data out. A
 *   customer who has decided to leave must be able to mint a key and export,
 *   and a gate that stopped them would be holding their community hostage.
 * - **`/v1/billing/*`.** The checkout and the portal are the way *out* of the
 *   locked state. Gating them would be a lock whose key is behind the lock.
 * - **`DELETE /v1/events/subscriptions/{id}`.** Cancelling an agent's delivery
 *   stops a copy leaving the workspace.
 * - **Erasure routes.** `POST /v1/members/{id}/erase` and the compatibility
 *   `DELETE /community/v1/user/{email}`. Erasure is a legal obligation to a
 *   third party (ADR 0016). It does not become optional because an invoice was
 *   not paid, and it is the one destructive path in the product, so refusing it
 *   would leave data we were asked to remove.
 */
import { BILLING_HINT, type BillingAccess, planAccess } from '@ocmgr/auth';
import { readPlan, type TenantDb } from '@ocmgr/db';
import type { MiddlewareHandler } from 'hono';
import { ApiError } from './errors.js';
import type { ApiEnv } from './principal.js';
import { boundRoutes, openApiPath } from './v1/bindings.js';

/**
 * How long an answer is reused, in milliseconds.
 *
 * A workspace's plan changes a handful of times a year, and without this every
 * `/community/v1` push would open a second transaction to ask about it — a
 * Zapier zap pushing a hundred contacts would double its database work to learn
 * the same thing a hundred times. Ten seconds is short enough that paying an
 * invoice unlocks the instance while the customer is still looking at the
 * screen, and long enough that a burst costs one read.
 *
 * It is per process and in memory, like the API key `last_used_at` debounce
 * beside it. Two replicas hold two copies; both are at most ten seconds stale
 * about the same fact.
 */
export const PLAN_CACHE_MS = 10_000;

/** Past this many workspaces the oldest entries go. An instance serves few. */
const MAX_CACHE_ENTRIES = 1_000;

export interface BillingGateOptions {
  db: TenantDb;
  /** Injected in tests; `Date.now()` otherwise. */
  now?: () => number;
  cacheMs?: number;
}

/**
 * "May this workspace write?", cached.
 *
 * One of these per process rather than one per mount: `/v1`, `/community/v1`,
 * `/api/v2` and `/mcp/{workspace}` are four doors into the same question, and
 * four caches would answer it four times for one customer's burst — and, worse,
 * would let a paid invoice unlock one surface ten seconds before another.
 */
export interface PlanGate {
  access(workspaceId: string): Promise<BillingAccess>;
}

export function planGate(options: BillingGateOptions): PlanGate {
  const now = options.now ?? Date.now;
  const ttl = options.cacheMs ?? PLAN_CACHE_MS;
  const cache = new Map<string, { at: number; access: BillingAccess }>();

  return {
    async access(workspaceId: string): Promise<BillingAccess> {
      const hit = cache.get(workspaceId);
      const at = now();
      if (hit !== undefined && at - hit.at < ttl) return hit.access;
      const plan = await options.db.tenant(workspaceId, (tx) => readPlan(tx));
      const access = planAccess(plan, new Date(at));
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done !== true) cache.delete(oldest.value);
      }
      cache.set(workspaceId, { at, access });
      return access;
    },
  };
}

/** Methods that change something. HEAD and OPTIONS are reads by definition. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The `/v1` addresses that use an unsafe method and are nonetheless reads.
 *
 * Derived from the tool's write flag. Authorization is independent: an admin
 * read is still a read for billing. A tool that becomes a write leaves this
 * set in the same edit that changes its flag.
 *
 * Built once, on the first unsafe request rather than at import, because
 * `boundRoutes()` throws on a binding naming a tool that does not exist and the
 * place that should say so is `app.ts`, where it is already called.
 *
 * The patterns are anchored and only `{param}` is a wildcard, so a path
 * traversal or a suffix cannot smuggle a write in behind a read's address.
 */
let readScopedUnsafe: RegExp[] | undefined;

export function readScopedUnsafeRoutes(): RegExp[] {
  if (readScopedUnsafe !== undefined) return readScopedUnsafe;
  readScopedUnsafe = boundRoutes()
    .filter((route) => !READ_METHODS.has(route.method))
    .filter((route) => !route.definition.write)
    .map((route) => {
      const pattern = openApiPath(route.path)
        // Everything outside a `{param}` is a literal, colon-verbs included.
        .split(/(\{[a-zA-Z_]+\})/)
        .map((part) =>
          /^\{[a-zA-Z_]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('');
      return new RegExp(`^${route.method} /v1${pattern}$`);
    });
  return readScopedUnsafe;
}

/** Paths that work whatever the plan says. See this file's header for why. */
export function exemptFromGate(method: string, path: string): boolean {
  if (
    path === '/v1/sso/scim' ||
    path.startsWith('/v1/sso/scim/') ||
    path === '/auth/scim/v2' ||
    path.startsWith('/auth/scim/v2/')
  )
    return true;
  if (path === '/v1/api-keys' || path.startsWith('/v1/api-keys/')) return true;
  if (path.startsWith('/v1/billing')) return true;
  // Export authorization requires write scope even when the plan is read-only.
  if (method === 'GET' && path === '/v1/export') return true;
  // Cancelling agent delivery must remain possible after a plan lapses.
  if (method === 'DELETE' && path.startsWith('/v1/events/subscriptions/')) return true;
  if (method === 'DELETE' && path.startsWith('/community/v1/user/')) return true;
  if (method === 'POST' && /^\/v1\/members\/[^/]+\/erase$/.test(path)) return true;
  // A read that had to be a POST is still a read, and reads never stop.
  const address = `${method.toUpperCase()} ${path}`;
  return readScopedUnsafeRoutes().some((pattern) => pattern.test(address));
}

/**
 * Refuse writes for a workspace whose plan has lapsed.
 *
 * Mounted after `authenticate`, because it needs the workspace, and before the
 * routers, because a refused write must not reach the engine. A request with no
 * principal passes through untouched: it is about to be refused with a 401 by
 * the middleware that does know, and answering 402 to somebody who has not
 * authenticated would tell a stranger whether a workspace is paying.
 */
export function billingGate(gate: PlanGate): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const principal = c.get('principal');
    if (principal === undefined) return next();
    if (READ_METHODS.has(c.req.method)) return next();
    if (exemptFromGate(c.req.method, c.req.path)) return next();
    const access = await gate.access(principal.workspaceId);
    if (access.writes) return next();
    throw paymentRequired(access);
  };
}

/**
 * The 402, with the fix in it.
 *
 * `details` carries the machine-readable half — the status, when it lapsed —
 * so a script can tell "not subscribed" from "subscription ended in March"
 * without parsing English, and the `hint` says what a person does about it. The
 * message says what still works, because the first thing somebody meeting this
 * error wants to know is whether their data is gone.
 */
export function paymentRequired(access: BillingAccess): ApiError {
  const ended = access.endsAt === null ? null : access.endsAt.toISOString().slice(0, 10);
  return new ApiError(
    'PAYMENT_REQUIRED',
    `${access.message ?? 'This workspace has no active subscription.'} Writing is paused; reading, search and export are not.`,
    BILLING_HINT,
    {
      planStatus: access.status,
      ...(ended !== null ? { planEndedAt: ended } : {}),
    },
  );
}
