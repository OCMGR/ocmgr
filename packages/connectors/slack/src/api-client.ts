/**
 * A minimal Slack Web API client that owns every wait.
 *
 * Slack rate-limits per method per workspace in tiers, and answers an
 * over-limit call with HTTP 429 plus `Retry-After` (seconds) — sometimes with
 * `{ok: false, error: 'ratelimited'}` and a 200, which is the same condition in
 * a different coat. Both are honoured. Between calls the client *paces* itself
 * to the method's documented tier rather than sprinting into the limit, because
 * a 429 on `users.list` costs a minute and the pacing costs three seconds.
 *
 * `fetch`, the sleeper and the clock are injectable, so tests exercise the
 * retry and pacing paths without waiting or touching the network. `signal`
 * aborts a sleep as well as a request.
 *
 * A `{ok: false}` body is an error with Slack's own code on it: callers branch
 * on `missing_scope`, `not_in_channel` and friends rather than on a message.
 */
import { setTimeout as sleepTimer } from 'node:timers/promises';
import { ConnectorRateLimitError, connectorRetryAfterMs } from '@ocmgr/core';
import {
  fetchForKind,
  ResponseBodyLimitError,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { SLACK_ERROR_CODES } from './error-codes.js';
import { SLACK_BOT_SCOPES } from './manifest.js';

export type Sleeper = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Slack's documented per-method tiers, as the minimum gap between calls. */
export const TIER_INTERVAL_MS: Readonly<Record<number, number>> = {
  1: 60_000, // 1+ per minute
  2: 3_000, // 20+ per minute
  3: 1_200, // 50+ per minute
  4: 600, // 100+ per minute
};

/**
 * Method → tier. `conversations.history` is Tier 3 for the internal,
 * customer-built app `deploy/slack-manifest.yaml` creates; a *distributed*
 * non-Marketplace app created after 2025-05-29 gets 1 request/minute and 15
 * messages per call instead, which is why the manifest tells the operator to
 * make their own app. Unknown methods pace at Tier 3.
 */
export const METHOD_TIER: Readonly<Record<string, number>> = {
  'auth.test': 4,
  'team.info': 3,
  'users.list': 2,
  'users.info': 4,
  'users.profile.get': 4,
  'conversations.list': 2,
  'conversations.members': 4,
  'conversations.history': 3,
  'conversations.replies': 3,
  'conversations.join': 3,
  /** Opening a DM: Tier 4, and asked once per person rather than per card. */
  'conversations.open': 4,
  /**
   * The two write methods. Slack documents `chat.postMessage` as "special":
   * roughly one message per second *per channel*, with short bursts allowed —
   * which is a per-channel budget this per-method pacer cannot express. It is
   * paced at Tier 4 here so a burst across many channels does not sprint, and
   * the per-channel second is enforced where it belongs, by the routing
   * engine's `ChannelPacer`.
   */
  'chat.postMessage': 4,
  'chat.update': 4,
};

export const DEFAULT_TIER = 3;
export const SERVER_ERROR_BACKOFF_MS = 2_000;
/** Slack sends `Retry-After` on every 429; this is the fallback when it does not. */
export const RATE_LIMIT_FALLBACK_MS = 60_000;

const defaultSleep: Sleeper = (ms, signal) => sleepTimer(ms, undefined, { signal });

export interface SlackClientOptions {
  deferRateLimits?: boolean;
  token: string;
  fetch?: typeof fetch;
  sleep?: Sleeper;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Retries on rate limits and 5xx before giving up. Default 3. */
  maxRetries?: number;
  /** Multiplier on `TIER_INTERVAL_MS`; `0` disables pacing. Default 1. */
  pacing?: number;
  /** Default `https://slack.com/api`. */
  baseUrl?: string;
  /**
   * Method → when it was last called, for tier pacing. Pass a map that outlives
   * the client to pace across clients: the connector makes a fresh client per
   * backfill page, and without a shared map the pacing would reset every page —
   * which is exactly when a paged walk hammers one method hardest.
   */
  lastCall?: Map<string, number>;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  signal?: AbortSignal;
}

export interface SlackClientStats {
  requests: number;
  sleeps: number;
  sleptMs: number;
  retries: number;
  rateLimited: number;
}

export interface SlackResponse<T> {
  data: T;
  /** Scopes the token actually holds, from `x-oauth-scopes`; empty when absent. */
  scopes: string[];
  headers: Headers;
}

/** A `{ok: false}` body, or a non-retryable HTTP status. `code` is Slack's `error`. */
export class SlackApiError extends Error {
  constructor(
    readonly code: string,
    readonly method: string,
    readonly status: number,
    readonly needed?: string,
    readonly provided?: string,
    readonly retryAfterSeconds?: number,
    options?: ErrorOptions,
  ) {
    super(
      `Slack ${method} failed: ${code}` +
        (needed !== undefined
          ? ` (needs ${needed}${provided !== undefined ? `, token has ${provided}` : ''})`
          : ''),
      options,
    );
    this.name = 'SlackApiError';
  }
}

interface SlackBody {
  ok: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  response_metadata?: { next_cursor?: string; scopes?: string[]; warnings?: string[] };
}

export type SlackOk<T> = T & SlackBody;

export type SlackParams = Record<string, string | number | boolean | undefined>;
export class SlackClient {
  readonly stats: SlackClientStats = {
    requests: 0,
    sleeps: 0,
    sleptMs: 0,
    retries: 0,
    rateLimited: 0,
  };
  private readonly token: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: Sleeper;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly pacing: number;
  private readonly baseUrl: string;
  private readonly log: SlackClientOptions['log'];
  private readonly signal: AbortSignal | undefined;
  /** Method → when it was last called, for tier pacing; may be shared. */
  private readonly lastCall: Map<string, number>;

  constructor(private readonly options: SlackClientOptions) {
    this.token = options.token;
    this.doFetch = options.fetch ?? fetchForKind('slack');
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.maxRetries = options.maxRetries ?? 3;
    this.pacing = options.pacing ?? 1;
    this.baseUrl = options.baseUrl ?? 'https://slack.com/api';
    this.log = options.log;
    this.signal = options.signal;
    this.lastCall = options.lastCall ?? new Map();
  }

  /**
   * One Web API call, form-encoded with the token in the Authorization header
   * (Slack's own recommendation, and it keeps the token out of the body we log).
   */
  async call<T = Record<string, unknown>>(
    method: string,
    params: SlackParams | (() => Promise<SlackParams>) = {},
  ): Promise<SlackResponse<SlackOk<T>>> {
    for (let attempt = 0; ; attempt += 1) {
      this.throwIfAborted();
      await this.pace(method);
      const body = new URLSearchParams();
      for (const [k, v] of Object.entries(typeof params === 'function' ? await params() : params)) {
        if (v !== undefined) body.set(k, String(v));
      }
      this.stats.requests += 1;
      this.lastCall.set(method, this.now());
      const signal = this.signal
        ? AbortSignal.any([this.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);
      let res: Response;
      try {
        res = await this.doFetch(`${this.baseUrl}/${method}`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${this.token}`,
            'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
            'user-agent': 'ocmgr',
          },
          body,
          signal,
        });
      } catch (error) {
        // A transport failure (DNS, reset connection) is worth the same short
        // backoff as a 5xx; anything the caller aborted is not.
        this.throwIfAborted();
        if (attempt >= this.maxRetries)
          throw new SlackApiError(
            'network',
            method,
            0,
            undefined,
            undefined,
            undefined,
            refusedDestination(error),
          );
        this.stats.retries += 1;
        await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt, 'slack.retry');
        continue;
      }

      if (res.status === 429) {
        // Start releasing the response before waiting, handing off, or throwing.
        // Cancellation itself must not stall retries or replace the HTTP error.
        void res.body?.cancel().catch(() => undefined);
        const wait = retryAfterMs(res.headers, this.now()) ?? RATE_LIMIT_FALLBACK_MS;
        this.stats.rateLimited += 1;
        if (this.options.deferRateLimits) throw new ConnectorRateLimitError(wait / 1000);
        if (attempt >= this.maxRetries) {
          throw new SlackApiError('ratelimited', method, 429, undefined, undefined, wait / 1000);
        }
        this.stats.retries += 1;
        this.log?.('slack: rate limited, waiting', { method, waitMs: wait, attempt: attempt + 1 });
        await this.pause(wait, 'slack.rate_limit');
        continue;
      }
      if (res.status >= 500 && res.status <= 599) {
        void res.body?.cancel().catch(() => undefined);
        if (attempt >= this.maxRetries) {
          throw new SlackApiError(`http_${res.status}`, method, res.status);
        }
        this.stats.retries += 1;
        await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt, 'slack.retry');
        continue;
      }

      let json: SlackOk<T> | null;
      try {
        json = (await readJsonBounded(res, { signal })) as SlackOk<T> | null;
      } catch (err) {
        if (err instanceof ResponseBodyLimitError) {
          throw new SlackApiError('response_too_large', method, res.status);
        }
        // Slack has the message already: to send it again would post it twice.
        if (err instanceof ResponseBodyTimeoutError && method !== 'chat.postMessage') {
          // The body stalled past the deadline: the same transport failure as
          // a reset connection, and worth the same retry. A caller abort is not.
          this.throwIfAborted();
          if (attempt >= this.maxRetries) throw new SlackApiError('network', method, res.status);
          this.stats.retries += 1;
          await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt, 'slack.retry');
          continue;
        }
        this.throwIfAborted();
        json = null;
      }
      if (json === null || typeof json !== 'object') {
        throw new SlackApiError('invalid_json', method, res.status);
      }
      // Slack also signals a rate limit with a 200 and `error: ratelimited`.
      if (json.ok !== true && json.error === 'ratelimited') {
        const wait = retryAfterMs(res.headers, this.now()) ?? RATE_LIMIT_FALLBACK_MS;
        this.stats.rateLimited += 1;
        if (this.options.deferRateLimits) throw new ConnectorRateLimitError(wait / 1000);
        if (attempt >= this.maxRetries)
          throw new SlackApiError(
            'ratelimited',
            method,
            res.status,
            undefined,
            undefined,
            wait / 1000,
          );
        this.stats.retries += 1;
        this.log?.('slack: rate limited, waiting', { method, waitMs: wait, attempt: attempt + 1 });
        await this.pause(wait, 'slack.rate_limit');
        continue;
      }
      if (json.ok !== true) {
        throw new SlackApiError(
          typeof json.error === 'string' && SLACK_ERROR_CODES.has(json.error)
            ? json.error
            : 'unknown_error',
          method,
          res.status,
          knownScopeList(json.needed),
          knownScopeList(json.provided),
        );
      }
      return { data: json, scopes: scopesFrom(res.headers, json), headers: res.headers };
    }
  }

  /** `call`, but a `{ok:false}` with one of `codes` returns `null` instead of throwing. */
  async callAllowing<T = Record<string, unknown>>(
    method: string,
    params: Record<string, string | number | boolean | undefined>,
    codes: readonly string[],
  ): Promise<SlackResponse<SlackOk<T>> | null> {
    try {
      return await this.call<T>(method, params);
    } catch (err) {
      if (err instanceof SlackApiError && codes.includes(err.code)) return null;
      throw err;
    }
  }

  /** Wait out the rest of this method's tier interval. */
  private async pace(method: string): Promise<void> {
    if (this.pacing <= 0) return;
    const last = this.lastCall.get(method);
    if (last === undefined) return;
    const interval = (TIER_INTERVAL_MS[METHOD_TIER[method] ?? DEFAULT_TIER] ?? 0) * this.pacing;
    const wait = last + interval - this.now();
    if (wait > 0) await this.pause(wait, 'slack.tier');
  }

  private async pause(
    ms: number,
    reason: 'slack.retry' | 'slack.rate_limit' | 'slack.tier',
  ): Promise<void> {
    this.throwIfAborted();
    this.stats.sleeps += 1;
    this.stats.sleptMs += ms;
    if (tracingEnabled())
      await withSpan(
        'pacing.wait',
        'INTERNAL',
        {
          'pacing.reason': reason,
          'pacing.planned_ms': ms,
        },
        () => this.sleep(ms, this.signal),
      );
    else await this.sleep(ms, this.signal);
    this.throwIfAborted();
  }

  private throwIfAborted(): void {
    if (this.signal?.aborted === true) {
      throw new Error('slack: aborted', { cause: this.signal.reason });
    }
  }
}

/** `Retry-After` in milliseconds, or `null` when the header is missing or junk. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  return connectorRetryAfterMs(headers.get('retry-after'), now);
}

function knownScopeList(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const scopes = new Set(value.split(',').map((scope) => scope.trim()));
  return SLACK_BOT_SCOPES.filter((scope) => scopes.has(scope)).join(',') || undefined;
}

/**
 * The scopes the token actually holds. Slack reports them in `x-oauth-scopes`
 * on every Web API response; `response_metadata.scopes` carries them too on
 * some methods, so both are read and the union returned.
 */
export function scopesFrom(headers: Headers, body?: { response_metadata?: { scopes?: string[] } }) {
  const fromHeader = (headers.get('x-oauth-scopes') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const fromBody = body?.response_metadata?.scopes ?? [];
  return [...new Set([...fromHeader, ...fromBody])];
}

/** Slack's paging convention: an empty `next_cursor` means "no more pages". */
export function nextCursor(body: { response_metadata?: { next_cursor?: string } }): string | null {
  const c = body.response_metadata?.next_cursor;
  return typeof c === 'string' && c.length > 0 ? c : null;
}
