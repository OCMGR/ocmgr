/**
 * Thin wrapper over bare `@octokit/core` (no retry/throttle plugins, so this
 * client owns every wait): one code path for REST and GraphQL so rate-limit
 * headers are read on every response. When `x-ratelimit-remaining` drops under
 * `minRemaining` the client waits until reset or throws to defer the call.
 * Without `deferRateLimits`, the following are retried, up to
 * `maxRetries` times: 429 and rate-limited 403s (primary: sleep to reset;
 * secondary/abuse: `retry-after`, else GitHub's documented one-minute wait
 * growing per attempt), GraphQL `RATE_LIMITED` errors, and transient 5xx with
 * a short backoff. The sleeper, the clock and `fetch` are injectable so tests
 * never wait or touch the network; `signal` aborts a sleep as well as a request.
 */
import { setTimeout as sleepTimer } from 'node:timers/promises';
import { ConnectorRateLimitError, connectorRetryAfterMs } from '@ocmgr/core';
import { fetchForKind, ResponseBodyLimitError, readBytesBounded } from '@ocmgr/egress';
import { Octokit } from '@octokit/core';
import { RequestError } from '@octokit/request-error';

export type Sleeper = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface ClientOptions {
  deferRateLimits?: boolean;
  token: string;
  fetch?: typeof fetch;
  sleep?: Sleeper;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Wait or defer below this many remaining requests. Default 50. */
  minRemaining?: number;
  /** Retries on rate limits and 5xx before giving up. Default 3. */
  maxRetries?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  signal?: AbortSignal;
}

export interface ClientStats {
  requests: number;
  sleeps: number;
  sleptMs: number;
  retries: number;
}

export interface GraphqlError {
  type?: string;
  message: string;
  path?: (string | number)[];
}

export interface GraphqlResult<T> {
  data: T | null;
  errors: GraphqlError[];
}

export const DEFAULT_MIN_REMAINING = 50;
/** GitHub asks for at least a minute after a secondary limit with no `retry-after`. */
export const SECONDARY_LIMIT_WAIT_MS = 60_000;
export const SERVER_ERROR_BACKOFF_MS = 2_000;

const defaultSleep: Sleeper = (ms, signal) => sleepTimer(ms, undefined, { signal });

type Headers = Record<string, string | number | undefined>;

/**
 * The most one api.github.com response may hold, and how long its body may
 * take to arrive.
 *
 * REST pages share the 64 MiB limit. Discussion reads fetch one root and at
 * most 100 comments or replies per checkpoint.
 */
export const GITHUB_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const GITHUB_BODY_TIMEOUT_MS = 120_000;

/**
 * Octokit reads every body with `Response.text()`, unbounded and retaining each
 * fragment. Read it here instead, through the shared byte, allocation and time
 * bounds, and hand Octokit one buffer. A failure is thrown from `fetch`, where
 * Octokit turns it into a `RequestError` carrying it as `cause`; a failure
 * surfaced from its own body read would be swallowed into an empty `data`.
 */
function boundedFetch(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetcher(input, init);
    if (!response.body) return response;
    const bytes = await readBytesBounded(response, {
      maxBytes: GITHUB_MAX_RESPONSE_BYTES,
      timeoutMs: GITHUB_BODY_TIMEOUT_MS,
      signal: init?.signal ?? undefined,
    });
    const bounded = new Response(new Uint8Array(bytes), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    Object.defineProperty(bounded, 'url', { value: response.url });
    return bounded;
  };
}

export class GitHubClient {
  readonly stats: ClientStats = { requests: 0, sleeps: 0, sleptMs: 0, retries: 0 };
  private readonly octokit: Octokit;
  private readonly sleep: Sleeper;
  private readonly now: () => number;
  private readonly minRemaining: number;
  private readonly maxRetries: number;
  private readonly log: ClientOptions['log'];
  private readonly signal: AbortSignal | undefined;

  constructor(private readonly options: ClientOptions) {
    this.octokit = new Octokit({
      auth: options.token,
      userAgent: 'ocmgr',
      request: {
        redirect: 'error',
        fetch: boundedFetch(options.fetch ?? fetchForKind('github')),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    });
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.minRemaining = options.minRemaining ?? DEFAULT_MIN_REMAINING;
    this.maxRetries = options.maxRetries ?? 3;
    this.log = options.log;
    this.signal = options.signal;
  }

  /** `octokit.request` with rate-limit handling. `route` is `"GET /orgs/{org}/repos"`. */
  async request<T = unknown>(
    route: string,
    params: Record<string, unknown> = {},
  ): Promise<{ data: T; headers: Headers; status: number }> {
    for (let attempt = 0; ; attempt += 1) {
      this.throwIfAborted();
      try {
        this.stats.requests += 1;
        const res = await this.octokit.request(route, params);
        await this.afterResponse(res.headers);
        return { data: res.data as T, headers: res.headers, status: res.status };
      } catch (err) {
        if (!(err instanceof RequestError)) throw err;
        // Octokit files a body over the limit as a 500; it is not transient.
        if (err.cause instanceof ResponseBodyLimitError) throw err;
        const wait = this.retryWait(err, attempt);
        if (wait !== null && err.status < 500 && this.options.deferRateLimits)
          throw new ConnectorRateLimitError(wait / 1000);
        if (wait === null || attempt >= this.maxRetries) throw err;
        this.stats.retries += 1;
        this.log?.('github: retrying request', {
          status: err.status,
          waitMs: wait,
          route,
          attempt: attempt + 1,
        });
        await this.pause(wait);
      }
    }
  }

  /**
   * GraphQL over the same path. A `RATE_LIMITED` error (HTTP 200) is retried
   * after reset like a 403, or deferred; other errors go to the caller, who
   * decides which are per-alias (`NOT_FOUND`) and which are fatal.
   */
  async graphql<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<GraphqlResult<T>> {
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.request<{ data?: T; errors?: GraphqlError[] }>('POST /graphql', {
        query,
        variables,
      });
      const errors = res.data.errors ?? [];
      const limited = errors.some((e) => e.type === 'RATE_LIMITED');
      if (!limited || attempt >= this.maxRetries) {
        return { data: res.data.data ?? null, errors };
      }
      const wait = resetWaitMs(res.headers, this.now()) ?? SECONDARY_LIMIT_WAIT_MS;
      if (this.options.deferRateLimits) throw new ConnectorRateLimitError(wait / 1000);
      this.stats.retries += 1;
      this.log?.('github: GraphQL rate limited, retrying', { waitMs: wait, attempt: attempt + 1 });
      await this.pause(wait);
    }
  }

  private retryWait(err: RequestError, attempt: number): number | null {
    const headers: Headers = err.response?.headers ?? {};
    if (err.status === 429 || (err.status === 403 && isRateLimited(headers, err.message))) {
      const retryAfter = connectorRetryAfterMs(headers['retry-after'], this.now());
      if (retryAfter !== null) return retryAfter;
      if (toNumber(headers['x-ratelimit-remaining']) === 0) {
        return resetWaitMs(headers, this.now()) ?? SECONDARY_LIMIT_WAIT_MS;
      }
      return SECONDARY_LIMIT_WAIT_MS * (attempt + 1);
    }
    if (err.status >= 500 && err.status <= 504) return SERVER_ERROR_BACKOFF_MS * 2 ** attempt;
    return null;
  }

  private async afterResponse(headers: Headers): Promise<void> {
    const remaining = toNumber(headers['x-ratelimit-remaining']);
    if (remaining === null || remaining >= this.minRemaining) return;
    const wait = resetWaitMs(headers, this.now());
    if (wait === null) return;
    if (this.options.deferRateLimits) throw new ConnectorRateLimitError(wait / 1000);
    this.log?.('github: near the rate limit, sleeping to reset', { remaining, waitMs: wait });
    await this.pause(wait);
  }

  private async pause(ms: number): Promise<void> {
    this.throwIfAborted();
    this.stats.sleeps += 1;
    this.stats.sleptMs += ms;
    await this.sleep(ms, this.signal);
    this.throwIfAborted();
  }

  private throwIfAborted(): void {
    if (this.signal?.aborted === true) {
      throw new Error('github: aborted', { cause: this.signal.reason });
    }
  }
}

function toNumber(v: string | number | undefined): number | null {
  if (v === undefined) return null;
  const n = typeof v === 'number' ? v : Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/** Milliseconds until `x-ratelimit-reset` (plus a second of slack), or `null` without the header. */
function resetWaitMs(headers: Headers, now: number): number | null {
  const reset = toNumber(headers['x-ratelimit-reset']);
  if (reset === null) return null;
  return Math.max(0, reset * 1000 - now) + 1000;
}

function isRateLimited(headers: Headers, message: string): boolean {
  return (
    headers['retry-after'] !== undefined ||
    toNumber(headers['x-ratelimit-remaining']) === 0 ||
    /rate limit|abuse detection/i.test(message)
  );
}

export { RequestError };
