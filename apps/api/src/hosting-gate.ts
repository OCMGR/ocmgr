/**
 * The hosting gate: the middleware that turns an ended hosted subscription into
 * a read-only instance, and never into a lost one.
 *
 * Authentication answers "who is calling"; this answers "is this instance paid
 * up", which has a different failure code and a different fix. It is mounted only
 * when `OCMGR_HOSTED=1`, so a self-hosted instance has no code path that can
 * refuse anything. It refuses **writes** with 402 and a sentence naming the fix.
 * Every read, export and search keeps working, and nothing is deleted.
 *
 * It is mounted on `/v1`, `/community/v1` and `/api/v2`. `/mcp/{workspace}` is
 * not middleware-shaped (one POST carries the tool name that decides whether it
 * writes), so `mcp.ts` asks the same {@link HostingGate} itself. Connection setup shares
 * this gate too. Only the stored state is cached.
 *
 * "Write" is the tool's own word for itself rather than the HTTP method.
 * `POST /v1/segments/preview` is a read that has to be a POST, so the scope comes
 * off `boundRoutes()`. See {@link readScopedUnsafeRoutes}.
 *
 * Exempt whatever the subscription says:
 *
 * - **`/v1/api-keys`.** Credentials are how somebody gets their data out.
 * - **`DELETE /v1/events/subscriptions/{id}`.** Cancelling an agent's delivery
 *   stops a copy leaving the workspace.
 * - **Automation callbacks** for existing deliveries and unsubscription.
 * - **Sink cleanup** decisions and retries for redactions and dissolutions.
 * - **Agent disconnection and SCIM.** Removing a person's access must not wait for an invoice.
 * - **Erasure routes.** `POST /v1/members/{id}/erase` and the compatibility
 *   `DELETE /community/v1/user/{email}`. Erasure is owed to a third party
 *   (ADR 0016) and does not become optional because an invoice was not paid.
 */
import {
  HOSTING_HINT,
  type HostingAccess,
  type HostingState,
  hostingAccess,
  readHostingState,
  schema,
  type TenantDb,
} from '@ocmgr/db';
import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { ApiError } from './errors.js';
import type { ApiEnv } from './principal.js';
import { boundRoutes, openApiPath } from './v1/bindings.js';

/**
 * How long the state is reused, in milliseconds. Without it every
 * `/community/v1` push would open a second transaction to ask. Ten seconds is
 * short enough that paying unlocks the instance while the customer is still
 * looking at the screen. Per process, in memory.
 */
export const HOSTING_CACHE_MS = 10_000;

export interface HostingGateOptions {
  db: TenantDb;
  /** Injected in tests; `Date.now()` otherwise. */
  now?: (() => number) | undefined;
  cacheMs?: number | undefined;
}

/** "May this instance be written to?", evaluated on every request. */
export interface HostingGate {
  /** The workspace only opens the transaction; the answer is the instance's. */
  access(workspaceId: string): Promise<HostingAccess>;
  /** Exempt routes with a write variant need their input before we can decide. */
  variantError(
    workspaceId: string,
    tool: string | null,
    input: unknown,
  ): Promise<ApiError | undefined>;
  /** Forget the cached state, after a new state is stored. */
  reset(): void;
}

export function hostingGate(options: HostingGateOptions): HostingGate {
  const now = options.now ?? Date.now;
  const ttl = options.cacheMs ?? HOSTING_CACHE_MS;
  let cached: { at: number; state: HostingState | null } | undefined;
  let generation = 0;
  return {
    async access(workspaceId) {
      const at = now();
      if (cached !== undefined && at - cached.at < ttl)
        return hostingAccess(cached.state, new Date(at));
      const started = generation;
      const state = await options.db.tenant(workspaceId, readHostingState);
      if (started === generation) cached = { at, state };
      return hostingAccess(state, new Date(now()));
    },
    async variantError(workspaceId, tool, input) {
      if (tool === 'automation_callback') {
        if ((input as { action?: unknown } | null)?.action !== 'subscribe') return;
      } else if (tool !== 'retry_sink_delivery') return;
      const access = await this.access(workspaceId);
      if (access.writes) return;
      if (tool === 'retry_sink_delivery') {
        const parsed = TOOL_DEFINITIONS.retry_sink_delivery.input.safeParse(input);
        if (parsed.success) {
          const d = schema.sinkDeliveries;
          const [row] = await options.db.tenant(workspaceId, (tx) =>
            tx.select({ action: d.action }).from(d).where(eq(d.id, parsed.data.delivery_id)),
          );
          if (row?.action === 'redact' || row?.action === 'dissolve') return;
        }
      }
      return paymentRequired(access);
    },
    reset() {
      generation++;
      cached = undefined;
    },
  };
}

/** Methods that change something. HEAD and OPTIONS are reads by definition. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The `/v1` addresses that use an unsafe method and are nonetheless reads.
 *
 * Derived from the tool's write flag. Authorization is independent: an admin
 * read is still a read here. A tool that becomes a write leaves this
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

/** Paths that work whatever the subscription says. See this file's header for why. */
export function exemptFromGate(method: string, path: string): boolean {
  if (
    path === '/v1/sso/scim' ||
    path.startsWith('/v1/sso/scim/') ||
    path === '/auth/scim/v2' ||
    path.startsWith('/auth/scim/v2/')
  )
    return true;
  if (path === '/v1/api-keys' || path.startsWith('/v1/api-keys/')) return true;
  // Export authorization requires write scope even when the instance is read-only.
  if (method === 'GET' && path === '/v1/export') return true;
  // Cancelling agent delivery must remain possible after a subscription ends.
  if (method === 'DELETE' && path.startsWith('/v1/events/subscriptions/')) return true;
  if (method === 'DELETE' && path.startsWith('/community/v1/user/')) return true;
  if (method === 'POST' && /^\/v1\/members\/[^/]+\/erase$/.test(path)) return true;
  if (method === 'POST') {
    if (path === '/v1/agent-connections/disconnect') return true;
    // variantError checks subscription registration and the stored retry action.
    if (path === '/v1/automations/callback') return true;
    if (/^\/v1\/sink-deliveries\/[^/]+\/(retry|close-erasure)$/.test(path)) return true;
  }
  // A read that had to be a POST is still a read, and reads never stop.
  const address = `${method.toUpperCase()} ${path}`;
  return readScopedUnsafeRoutes().some((pattern) => pattern.test(address));
}

/**
 * Refuse writes once the hosted subscription has ended.
 *
 * Mounted after `authenticate`, because it needs the workspace, and before the
 * routers, because a refused write must not reach the engine. A request with no
 * principal passes through untouched: it is about to be refused with a 401 by
 * the middleware that does know, and answering 402 to somebody who has not
 * authenticated would tell a stranger whether the instance is paid for.
 */
export function refuseLapsedWrites(gate: HostingGate): MiddlewareHandler<ApiEnv> {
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
 * The 402, with the fix in it. `details` carries the machine-readable half and
 * the page a person pays on; the message says what still works, because the first
 * thing somebody meeting this wants to know is whether their data is gone.
 */
export function paymentRequired(access: HostingAccess): ApiError {
  return new ApiError(
    'PAYMENT_REQUIRED',
    `${access.message ?? 'This instance has no active subscription.'} You can still read, search and export, but you can’t make changes.`,
    HOSTING_HINT,
    {
      status: access.status,
      readOnlyAt: access.readOnlyAt?.toISOString() ?? null,
      manageUrl: access.manageUrl,
    },
  );
}
