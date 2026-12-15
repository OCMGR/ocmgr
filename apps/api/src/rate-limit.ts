/**
 * Per-key rate limiting: one token bucket per API key, in this process.
 *
 * In-process is honest about what it is. It is exactly right for self-host,
 * where there is one API container, and it is approximately right for hosted,
 * where N replicas each enforce the limit and the effective ceiling is N×.
 * Limits are not shared across replicas.
 *
 * The numbers a caller sees are Common Room's, because the compat router has to
 * report them in their shape: `intervalLimit` requests per `intervalResetSeconds`,
 * with `intervalRemaining` and `waitMs`. A token bucket refills continuously
 * rather than in steps, so "the interval" is a fiction the response tells; the
 * fiction is the documented one, and `waitMs` — how long until one more request
 * is allowed — is exact.
 */

import {
  IntakeDeadline,
  IntakeUnavailableError,
  intakeRetryBudget,
  withIntakeDeadline,
} from '@ocmgr/engine';
import { metricsEnabled, recordMetric } from '@ocmgr/telemetry';
import type { Context, MiddlewareHandler } from 'hono';
import type { ApiEnv } from './principal.js';
import { bucketAddress, clientIp } from './trusted-proxy.js';

export interface RateLimitPolicy {
  /** Requests per interval. */
  limit: number;
  /** The interval, in seconds. */
  intervalSeconds: number;
}

/**
 * How many buckets one process will hold before it starts dropping the oldest.
 *
 * Per-client buckets (ADR 0024) turn the map's size into something a stranger
 * chooses, and `sweep()` alone does not bound it: a bucket is only dropped once
 * it has refilled, and between two sweeps a flood from fresh addresses adds one
 * entry per address. At roughly 100 bytes an entry this ceiling is a few
 * megabytes, which is a great deal less than the heap and a great deal more
 * than any real instance reaches — an API with a hundred thousand distinct
 * callers a minute is not being rate-limited in one process anyway.
 *
 * Overflow sweeps first, which drops precisely the buckets that are
 * indistinguishable from an unseen client, and only evicts if that was not
 * enough. Eviction is in insertion order and is a real (if bounded) weakness:
 * an attacker who can create buckets faster than they refill can push somebody
 * else's throttle out of the map. Nothing in-process fixes that — it is the
 * same "N addresses buy N budgets" trade ADR 0024 names.
 */
export const MAX_BUCKETS = 100_000;

/** Common Room's documented default for the Core API, and a sane one for ours. */
export const DEFAULT_RATE_LIMIT: RateLimitPolicy = { limit: 600, intervalSeconds: 60 };

export interface RateLimitVerdict {
  allowed: boolean;
  /** `intervalLimit`: requests permitted per interval. */
  limit: number;
  /** `intervalRemaining`, floored — a caller cannot spend a third of a request. */
  remaining: number;
  /** `intervalResetSeconds`: the length of one interval. */
  intervalResetSeconds: number;
  /** How long until the next request would be allowed. 0 when one is allowed now. */
  waitMs: number;
  /** Epoch seconds when a full bucket would be restored; the `X-RateLimit-Reset` header. */
  resetAt: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly elapsedClock: () => number;
  private readonly wallClock: () => number;

  constructor(
    private readonly policy: RateLimitPolicy = DEFAULT_RATE_LIMIT,
    clock?: () => number,
    private readonly maxBuckets: number = MAX_BUCKETS,
  ) {
    // Refill on elapsed time. Only the public reset timestamp is a wall-clock instant.
    this.elapsedClock = clock ?? (() => performance.now());
    this.wallClock = clock ?? (() => Date.now());
  }

  /**
   * Keep the map bounded. Called on every write that adds a key.
   *
   * `sweep()` first: a fully refilled bucket carries no information, so dropping
   * one costs nothing and on any ordinary instance that is the whole of it.
   * Only a flood of distinct addresses gets past it, and then the oldest
   * entries go — bounded memory being the property worth keeping when the
   * alternative is the process dying and limiting nobody at all.
   */
  private bound(): void {
    if (this.buckets.size <= this.maxBuckets) return;
    this.sweep();
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= this.maxBuckets) break;
      this.buckets.delete(key);
    }
  }

  /** Take one token for `key`, or report how long until there is one. */
  take(key: string): RateLimitVerdict {
    const now = this.elapsedClock();
    const { limit, intervalSeconds } = this.policy;
    const perMs = limit / (intervalSeconds * 1000);
    const bucket = this.buckets.get(key) ?? { tokens: limit, updatedAt: now };
    const updatedAt = Math.max(now, bucket.updatedAt);
    const refilled = Math.min(limit, bucket.tokens + (updatedAt - bucket.updatedAt) * perMs);
    const allowed = refilled >= 1;
    const tokens = allowed ? refilled - 1 : refilled;
    this.buckets.set(key, { tokens, updatedAt });
    this.bound();
    return {
      allowed,
      limit,
      remaining: Math.floor(tokens),
      intervalResetSeconds: intervalSeconds,
      waitMs: allowed ? 0 : Math.ceil((1 - tokens) / perMs),
      resetAt: Math.ceil((this.wallClock() + (limit - tokens) / perMs) / 1000),
    };
  }

  /**
   * Give back a token a caller took and turned out not to owe: the tracked-link
   * redirect charges a database lookup before it knows whether the slug exists,
   * and a slug that does is not somebody enumerating.
   */
  refund(key: string): void {
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return;
    bucket.tokens = Math.min(this.policy.limit, bucket.tokens + 1);
  }

  /**
   * Would `take` succeed, without spending a token?
   *
   * For the one caller that has to decide whether to do expensive work *before*
   * it knows whose budget to charge: `/mcp/{workspace}` verifies a JWT
   * signature against a key set before it can name the caller, and a flood of
   * forged tokens would otherwise buy that verification for nothing. The
   * shared anonymous bucket is charged after a failure, as everywhere else —
   * this only refuses to start when it is already empty.
   */
  peek(key: string): RateLimitVerdict {
    const now = this.elapsedClock();
    const { limit, intervalSeconds } = this.policy;
    const perMs = limit / (intervalSeconds * 1000);
    const bucket = this.buckets.get(key) ?? { tokens: limit, updatedAt: now };
    const tokens = Math.min(limit, bucket.tokens + Math.max(0, now - bucket.updatedAt) * perMs);
    return {
      allowed: tokens >= 1,
      limit,
      remaining: Math.floor(tokens),
      intervalResetSeconds: intervalSeconds,
      waitMs: tokens >= 1 ? 0 : Math.ceil((1 - tokens) / perMs),
      resetAt: Math.ceil((this.wallClock() + (limit - tokens) / perMs) / 1000),
    };
  }

  /**
   * Drop buckets that have refilled completely — they are indistinguishable
   * from a key that has never been seen, so keeping them is only memory. Called
   * on a timer by whoever owns the limiter; without it a process that serves a
   * million distinct keys holds a million objects for ever.
   */
  sweep(): number {
    const now = this.elapsedClock();
    const perMs = this.policy.limit / (this.policy.intervalSeconds * 1000);
    let dropped = 0;
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.updatedAt) * perMs >= this.policy.limit) {
        this.buckets.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  get size(): number {
    return this.buckets.size;
  }
}

/**
 * The budget a request that never resolved to a key is charged against.
 *
 * Everything before `resolveApiKey` succeeds is unauthenticated, so it cannot be
 * limited per key — and it must not be limited per anything the caller supplies
 * either, because a bucket keyed on a presented token is a map an attacker sizes.
 * So: one fixed bucket for every failed authentication in the process. A caller
 * with a working key never touches it; a key-guessing loop exhausts it in one
 * interval and is answered 429 without a database read. `keyId` is a uuid, so
 * this string cannot collide with a real key's bucket.
 *
 * It is the *fallback*: see {@link anonymousBucket}, which splits it per client
 * address wherever the deployment can name one.
 */
export const ANONYMOUS_BUCKET = 'anonymous';

/**
 * The unauthenticated budget for one client, when there is one (ADR 0024).
 *
 * A single shared bucket is safe and unfair: a key-guessing loop, or one broken
 * script retrying a revoked token, spends the whole instance's allowance and
 * every *other* stranger — including everybody trying to sign in — is answered
 * 429 for the rest of the interval.
 *
 * So when `OCMGR_TRUST_PROXY` lets the process name the caller's address,
 * each address gets a bucket of its own and one bad client is one bad bucket.
 * When it cannot — nothing configured, or a chain that does not match what the
 * operator described — the shared bucket keeps unauthenticated work limited.
 *
 * The trade is deliberate and worth naming: N addresses buy N budgets, so this
 * bounds *per-client* abuse and not the instance's total work. Nothing
 * in-process can bound the latter; that is the proxy's job, and each request
 * this gates costs one indexed read.
 *
 * **On IPv6 the bucket is the /64, not the address** ({@link bucketAddress}).
 * A per-address bucket there is not a per-client bucket at all: the smallest
 * allocation anybody receives is a /64, so one attacker on the cheapest VPS
 * available has eighteen quintillion budgets and eighteen quintillion map
 * entries to spend them from. Two people behind one prefix share a bucket,
 * just as two people behind one IPv4 NAT do.
 *
 * `anon:` rather than a bare address, so that an address can never collide with
 * the `user:` or key-id namespaces sharing the map.
 */
export function anonymousBucket(clientIp: string | null): string {
  return clientIp === null ? ANONYMOUS_BUCKET : `anon:${bucketAddress(clientIp)}`;
}

/** The headers every response carries, limited or not (the vendored spec documents them). */
export function rateLimitHeaders(v: RateLimitVerdict): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(v.limit),
    'X-RateLimit-Remaining': String(v.remaining),
  };
  if (!v.allowed) {
    headers['X-RateLimit-Reset'] = String(v.resetAt);
    // RFC 9110 §10.2.3: delta-seconds or an HTTP-date, and an ISO-8601 string is
    // neither — a client parsing it strictly reads the header as absent and
    // retries immediately. Seconds, and how long until *one* request is allowed
    // rather than until the bucket is full, which is what a caller is asking.
    headers['Retry-After'] = String(Math.max(1, Math.ceil(v.waitMs / 1000)));
  }
  return headers;
}

/**
 * Webhook admission has two stages.
 *
 * - **Receiving.** A request whose body is still arriving holds no database
 *   connection. At most `receiving` are admitted per process, and
 *   `receivingPerClient` from one client address. The client's count is
 *   released as soon as the body has arrived, so a provider sending many quick
 *   deliveries from one address is not refused.
 * - **Database.** Once its body has arrived, a request waits (in order, up to
 *   `databaseWaitMs`, with at most `queue` waiting) for one of `databaseSlots`,
 *   sized from the API pool so webhooks always leave connections for the rest.
 *
 * Admission limits answer 429 with `Retry-After`; an exhausted intake deadline
 * answers 503. Each limit has an environment override (`webhookLimits`);
 * `serve --rate-limit` can lower the receiving cap.
 */
export interface WebhookLimits {
  receiving: number;
  receivingPerClient: number;
  databaseSlots: number;
  databaseWaitMs: number;
  queue: number;
}

/** Connections each API process keeps for everything that is not a webhook. */
export const WEBHOOK_POOL_HEADROOM = 2;
/** Bodies retained while waiting for a database slot, across all webhook routes. */
export const WEBHOOK_QUEUE_BYTES = 32 * 1024 * 1024;

const positiveInt = (value: string | undefined, fallback: number, minimum = 1): number => {
  const parsed = value === undefined || value === '' ? Number.NaN : Number(value);
  return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback;
};

export function apiPoolSize(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.OCMGR_DB_POOL_SIZE, 10, 2);
}

/** The webhook limits for this process, from the environment (see `doctor/env.ts`). */
export function webhookLimits(env: NodeJS.ProcessEnv = process.env): WebhookLimits {
  const pool = apiPoolSize(env);
  return {
    receiving: positiveInt(env.OCMGR_WEBHOOK_RECEIVING, 64),
    receivingPerClient: positiveInt(env.OCMGR_WEBHOOK_RECEIVING_PER_CLIENT, 8),
    databaseSlots: Math.min(
      pool - 1,
      positiveInt(env.OCMGR_WEBHOOK_DB_SLOTS, Math.max(2, pool - WEBHOOK_POOL_HEADROOM)),
    ),
    databaseWaitMs: positiveInt(env.OCMGR_WEBHOOK_DB_WAIT_MS, 1_000),
    queue: positiveInt(env.OCMGR_WEBHOOK_QUEUE, 512),
  };
}

/** Call only after the receiver has verified its signature/secret and source. */
export function verifiedWebhook(c: Context<ApiEnv>): void {
  c.get('webhookVerified')?.();
}

/** Call after the final receipt transaction commits, before queue notification. */
export function committedWebhook(c: Context<ApiEnv>): void {
  c.get('webhookCommitted')?.();
}

/** Retain admission for best-effort database work without delaying the response. */
export function trackWebhookWork(c: Context<ApiEnv>, work: Promise<unknown>): void {
  c.get('webhookPending')?.push(work);
}

/** Why a webhook or push was refused; a fixed label vocabulary (packages/telemetry). */
export type WebhookRefusalReason =
  | 'client_inflight'
  | 'global_inflight'
  | 'database_busy'
  | 'rate_limited';
const countedRefusals = new WeakSet<object>();
export function recordIngressRefusal(error: object, reason: WebhookRefusalReason = 'rate_limited') {
  if (!metricsEnabled() || countedRefusals.has(error)) return;
  countedRefusals.add(error);
  recordMetric('datum.webhook.refusals', 1, { reason });
}
export function isIngressPath(path: string): boolean {
  return (
    path.startsWith('/webhooks/') ||
    /^\/v1\/sources\/[^/]+\/push$/.test(path) ||
    /^\/community\/v1\/source\/[^/]+\/(user|activity)$/.test(path)
  );
}
/** Before verification, charge only the client; bound receiving and database work. */
export function webhookIngress(
  policy: RateLimitPolicy = DEFAULT_RATE_LIMIT,
  limits: WebhookLimits = webhookLimits(),
): MiddlewareHandler<ApiEnv> {
  const limiter = new RateLimiter({ ...policy, limit: policy.limit * 10 });
  const maxReceiving = Math.max(1, Math.min(limits.receiving, policy.limit));
  const perClient = Math.min(limits.receivingPerClient, maxReceiving);
  const clients = new Map<string, number>();
  let receiving = 0;
  let inDatabase = 0;
  let queuedBytes = 0;
  const waiters: (() => void)[] = [];
  /** Hand a database slot straight to the next waiter, or free it. */
  const releaseDatabase = () => {
    const next = waiters.shift();
    if (next) next();
    else inDatabase--;
  };
  return async (c, next) => {
    const ip = `webhook:${anonymousBucket(clientIp(c))}`;
    const refuse = (
      verdict: RateLimitVerdict,
      reason: WebhookRefusalReason = 'rate_limited',
    ): never => {
      for (const [name, value] of Object.entries(rateLimitHeaders(verdict))) c.header(name, value);
      const error = Object.assign(new Error('Webhook ingress limit exceeded'), {
        rateLimited: verdict,
      });
      recordIngressRefusal(error, reason);
      throw error;
    };
    const busy = (reason: WebhookRefusalReason) =>
      refuse({ ...limiter.peek(ip), allowed: false, remaining: 0, waitMs: 1000 }, reason);
    const verdict = limiter.take(ip);
    if (!verdict.allowed) refuse(verdict);
    // A global refusal takes precedence when both receiving caps are full.
    if (receiving >= maxReceiving) busy('global_inflight');
    if ((clients.get(ip) ?? 0) >= perClient) busy('client_inflight');

    let stillReceiving = true;
    receiving++;
    clients.set(ip, (clients.get(ip) ?? 0) + 1);
    const doneReceiving = () => {
      if (!stillReceiving) return;
      stillReceiving = false;
      receiving--;
      const fromClient = (clients.get(ip) ?? 1) - 1;
      if (fromClient === 0) clients.delete(ip);
      else clients.set(ip, fromClient);
    };

    // One intake deadline covers the body, the slot wait, pool checkout and
    // every database attempt (#488); Slack must be acknowledged within 3 s.
    const deadline = new IntakeDeadline(
      intakeRetryBudget(),
      undefined,
      c.req.path.startsWith('/webhooks/slack/') ? 2500 : 8000,
    );
    let holdsDatabase = false;
    const doneDatabase = () => {
      if (!holdsDatabase) return;
      holdsDatabase = false;
      releaseDatabase();
    };
    c.set('webhookCommitted', doneDatabase);
    c.set('webhookDatabase', async (retainedBytes) => {
      doneReceiving();
      if (holdsDatabase) return;
      // A body can finish before an already-due deadline timer runs. Do not
      // acquire or queue a slot that the completed request could never release.
      deadline.attemptMs();
      if (inDatabase < limits.databaseSlots) inDatabase++;
      else {
        if (waiters.length >= limits.queue || queuedBytes + retainedBytes > WEBHOOK_QUEUE_BYTES)
          busy('database_busy');
        queuedBytes += retainedBytes;
        let wake: () => void = () => undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The slot wait is a sub-limit of the intake deadline, leaving time
        // for one useful database attempt after the slot is granted.
        const waitMs = deadline.slotWaitMs(limits.databaseWaitMs);
        const deadlineFirst = waitMs < limits.databaseWaitMs;
        const granted = await new Promise<boolean>((resolve) => {
          wake = () => resolve(true);
          waiters.push(wake);
          timer = setTimeout(() => resolve(false), waitMs);
        });
        queuedBytes -= retainedBytes;
        clearTimeout(timer);
        if (!granted) {
          const index = waiters.indexOf(wake);
          if (index >= 0) waiters.splice(index, 1);
          // A slot handed over just as the wait expired is passed on, not lost.
          else releaseDatabase();
          // Out of intake time: 503 with Retry-After, as any expired intake.
          if (deadlineFirst) throw new IntakeUnavailableError();
          busy('database_busy');
        }
      }
      holdsDatabase = true;
    });
    let verified = false;
    c.set('webhookVerified', () => {
      if (verified) return;
      verified = true;
      // A verified delivery gives its client token back: providers send from a
      // few addresses, so only unverified traffic spends the per-client budget.
      limiter.refund(ip);
      // Instance-app routes are signed by the provider for every tenant at once,
      // so only connection routes carry a per-connection budget.
      const id = c.req.param('connection');
      if (!id) return;
      const budget = limiter.take(`webhook:connection:${id.toLowerCase()}`);
      if (!budget.allowed) refuse(budget);
    });
    const pending: Promise<unknown>[] = [];
    c.set('webhookPending', pending);
    try {
      await withIntakeDeadline(deadline, next);
    } finally {
      const release = () => {
        doneReceiving();
        doneDatabase();
      };
      if (pending.length === 0) release();
      else void Promise.allSettled(pending).then(release);
    }
  };
}

/** Authenticated binary reads share an images budget, independent of API/UI actions. */
export const IMAGE_RATE_LIMIT: RateLimitPolicy = { limit: 3000, intervalSeconds: 60 };
export function imageRequestBucket(principal: string, method: string, path: string): string | null {
  return method === 'GET' &&
    /^\/v1\/(?:members\/[^/]+\/avatar|organisations\/[^/]+\/logo|tracked-links\/[^/]+\/icon)$/.test(
      path,
    )
    ? `images:${principal}`
    : null;
}
