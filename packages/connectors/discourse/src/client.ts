/**
 * A minimal Discourse API client that owns every wait.
 *
 * Auth is two headers, `Api-Key` and `Api-Username` — Discourse dropped the
 * `?api_key=` query form because it leaks the key into every access log, and a
 * key is *impersonating* the named user, so the username decides what the call
 * can see. Nothing here ever puts the key in a URL.
 *
 * Rate limits, verified against Discourse's own defaults (`config/discourse_defaults.conf`,
 * `max_admin_api_reqs_per_minute = 60`): an admin API key gets **60 requests a
 * minute**, which is the tightest budget of any connector we have. So the
 * client *paces* — one request every second by default — rather than sprinting
 * into the limit, because a 429 costs the rest of the minute and the pacing
 * costs a second.
 *
 * Discourse answers an over-limit call two different ways and both are handled:
 *
 * - `lib/middleware/request_tracker.rb` returns **429 with `Retry-After`
 *   (seconds), a `Discourse-Rate-Limit-Error-Code` header and a `text/plain`
 *   body**. There is no JSON to parse; a client that assumed JSON would throw
 *   on the retry path itself.
 * - `ApplicationController`'s `RateLimiter::LimitExceeded` rescue returns **429
 *   with a JSON body** — `{"errors": […], "error_type": "rate_limit",
 *   "extras": {"wait_seconds": n}}` — and the same `Retry-After` header.
 *   `extras.wait_seconds` is read as the fallback when the header is missing.
 *
 * `fetch`, the sleeper and the clock are injectable, so tests exercise the
 * retry and pacing paths without waiting or touching the network. `signal`
 * aborts a sleep as well as a request.
 */
import { setTimeout as sleepTimer } from 'node:timers/promises';
import { ConnectorRateLimitError, stripTrailingCharacters } from '@ocmgr/core';
import {
  egressPolicy,
  fetchForKind,
  ResponseBodyLimitError,
  ResponseBodyTimeoutError,
  readJsonBounded,
} from '@ocmgr/egress';
export type Sleeper = (ms: number, signal?: AbortSignal) => Promise<void>;

/**
 * The documented admin budget, as the minimum gap between calls. Discourse
 * limits *per key*, not per endpoint, so unlike Slack there is one interval and
 * no per-method tier table: every call this connector makes spends from the
 * same 60-a-minute bucket.
 */
export const ADMIN_REQS_PER_MINUTE = 60;
export const REQUEST_INTERVAL_MS = Math.ceil(60_000 / ADMIN_REQS_PER_MINUTE);

export const SERVER_ERROR_BACKOFF_MS = 2_000;
/** Discourse sends `Retry-After` on every 429; this is the fallback when it does not. */
export const RATE_LIMIT_FALLBACK_MS = 60_000;

const defaultSleep: Sleeper = (ms, signal) => sleepTimer(ms, undefined, { signal });

export interface DiscourseClientOptions {
  deferRateLimits?: boolean;
  /** Forum root, e.g. `https://meta.discourse.org`. Trailing slash optional. */
  baseUrl: string;
  apiKey: string;
  apiUsername: string;
  fetch?: typeof fetch;
  sleep?: Sleeper;
  /** Milliseconds since the epoch; default `Date.now`. */
  now?: () => number;
  /** Retries on rate limits and 5xx before giving up. Default 3. */
  maxRetries?: number;
  /** Multiplier on `REQUEST_INTERVAL_MS`; `0` disables pacing. Default 1. */
  pacing?: number;
  /**
   * When the last request went out, for pacing. Pass a map that outlives the
   * client to pace across clients: the connector makes a fresh client per
   * backfill page, and without a shared cell the pacing would reset every page —
   * which is exactly when a paged walk spends its budget fastest.
   */
  lastCall?: { at: number | null };
  log?: (message: string, fields?: Record<string, unknown>) => void;
  signal?: AbortSignal;
  /** Per request/body deadline; defaults to thirty seconds. */
  timeoutMs?: number;
}

export interface DiscourseClientStats {
  requests: number;
  sleeps: number;
  sleptMs: number;
  retries: number;
  rateLimited: number;
}

export interface DiscourseResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

/** A non-retryable HTTP status, or a body that is not the JSON we asked for. */
export class DiscourseApiError extends Error {
  constructor(
    readonly code: string,
    readonly path: string,
    readonly status: number,
    readonly detail?: string,
  ) {
    super(
      `Discourse ${path} failed: ${code} (HTTP ${status})${detail !== undefined ? ` — ${detail}` : ''}`,
    );
    this.name = 'DiscourseApiError';
  }
}

/** Statuses that mean "this credential cannot see this", not "the request failed". */
export const FORBIDDEN_STATUSES: readonly number[] = [401, 403, 404, 410, 422];

/** Strip a trailing slash so `${base}${path}` never doubles up. */
export function normaliseBaseUrl(raw: string): string {
  return stripTrailingCharacters(raw.trim(), '/');
}

export class DiscourseClient {
  readonly stats: DiscourseClientStats = {
    requests: 0,
    sleeps: 0,
    sleptMs: 0,
    retries: 0,
    rateLimited: 0,
  };
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiUsername: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: Sleeper;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly pacing: number;
  private readonly log: DiscourseClientOptions['log'];
  private readonly signal: AbortSignal | undefined;
  private readonly lastCall: { at: number | null };

  constructor(private readonly options: DiscourseClientOptions) {
    this.baseUrl = normaliseBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.apiUsername = options.apiUsername;
    this.doFetch = options.fetch ?? fetchForKind('discourse');
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.maxRetries = options.maxRetries ?? 3;
    this.pacing = options.pacing ?? 1;
    this.log = options.log;
    this.signal = options.signal;
    this.lastCall = options.lastCall ?? { at: null };
  }

  /** Absolute URL for a forum-relative path, for deep links on activity events. */
  url(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  }

  /**
   * One GET, JSON in and JSON out. `params` with an `undefined` value are
   * omitted, so a caller can pass an optional cursor without branching.
   */
  async get<T = Record<string, unknown>>(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
  ): Promise<DiscourseResponse<T>> {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined) query.set(k, String(v));
    }
    const qs = query.toString();
    const target = `${this.url(path)}${qs.length > 0 ? `?${qs}` : ''}`;

    // The hosted policy connects only to public destinations. A public DNS
    // result gives no confidentiality to a plain HTTP admin credential.
    if (egressPolicy() === 'deny' && new URL(target).protocol !== 'https:')
      throw new DiscourseApiError('http_denied', path, 0, 'Use HTTPS for the Discourse admin API.');
    for (let attempt = 0; ; attempt += 1) {
      this.throwIfAborted();
      await this.pace();
      this.stats.requests += 1;
      this.lastCall.at = this.now();
      const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 30_000);
      const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await this.doFetch(target, {
          method: 'GET',
          // Api-Key is not a standard credential header fetch strips on redirects.
          redirect: 'error',
          headers: {
            // Header auth only. `?api_key=` still works on old forums and is
            // exactly how a key ends up in an nginx access log.
            'api-key': this.apiKey,
            'api-username': this.apiUsername,
            accept: 'application/json',
            'user-agent': 'ocmgr',
          },
          signal,
        });
      } catch (err) {
        // A transport failure (DNS, reset connection) is worth the same short
        // backoff as a 5xx; anything the caller aborted is not.
        this.throwIfAborted();
        if (attempt >= this.maxRetries) throw err;
        this.stats.retries += 1;
        await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt);
        continue;
      }

      if (res.status === 429) {
        const wait = await rateLimitWaitMs(res, signal);
        this.stats.rateLimited += 1;
        if (this.options.deferRateLimits) throw new ConnectorRateLimitError(wait / 1000);
        if (attempt >= this.maxRetries) {
          throw new DiscourseApiError('too_many_requests', path, 429);
        }
        this.stats.retries += 1;
        this.log?.('discourse: rate limited, waiting', {
          path,
          waitMs: wait,
          attempt: attempt + 1,
        });
        await this.pause(wait);
        continue;
      }
      if (res.status >= 500 && res.status <= 599) {
        void res.body?.cancel().catch(() => undefined);
        if (attempt >= this.maxRetries) {
          throw new DiscourseApiError(`http_${res.status}`, path, res.status);
        }
        this.stats.retries += 1;
        await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt);
        continue;
      }
      if (!res.ok) {
        // Vendor errors can echo Api-Key headers or personal data. Only the
        // status may reach connection verification, import logs and job errors.
        void res.body?.cancel().catch(() => undefined);
        throw new DiscourseApiError(`http_${res.status}`, path, res.status);
      }

      let json: T | null;
      try {
        json = (await readJsonBounded(res, { signal })) as T | null;
      } catch (err) {
        // Neither of these is a rejected key: say what happened instead.
        if (err instanceof ResponseBodyLimitError) {
          throw new DiscourseApiError('response_too_large', path, res.status);
        }
        if (err instanceof ResponseBodyTimeoutError) {
          // The body stalled past the deadline: the same transport failure as
          // a reset connection, and worth the same retry. A caller abort is not.
          this.throwIfAborted();
          if (attempt >= this.maxRetries) {
            throw new DiscourseApiError('network', path, res.status);
          }
          this.stats.retries += 1;
          await this.pause(SERVER_ERROR_BACKOFF_MS * 2 ** attempt);
          continue;
        }
        json = null;
      }
      if (json === null || typeof json !== 'object') {
        // A 200 that is not JSON is almost always an HTML login page: the key
        // was rejected somewhere that renders rather than 401s (a forum behind
        // `login_required`, or a Cloudflare interstitial). Saying "invalid
        // JSON" beats handing the caller `undefined` fields.
        throw new DiscourseApiError('invalid_json', path, res.status);
      }
      return { data: json, status: res.status, headers: res.headers };
    }
  }

  /** `get`, but a status in `statuses` returns `null` instead of throwing. */
  async getAllowing<T = Record<string, unknown>>(
    path: string,
    params: Record<string, string | number | boolean | undefined>,
    statuses: readonly number[] = FORBIDDEN_STATUSES,
  ): Promise<DiscourseResponse<T> | null> {
    try {
      return await this.get<T>(path, params);
    } catch (err) {
      if (err instanceof DiscourseApiError && statuses.includes(err.status)) return null;
      throw err;
    }
  }

  /** Wait out the rest of the per-key interval. */
  private async pace(): Promise<void> {
    if (this.pacing <= 0) return;
    const last = this.lastCall.at;
    if (last === null) return;
    const wait = last + REQUEST_INTERVAL_MS * this.pacing - this.now();
    if (wait > 0) await this.pause(wait);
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
      throw new Error('discourse: aborted', { cause: this.signal.reason });
    }
  }
}

/** `Retry-After` in milliseconds, or `null` when the header is missing or junk. */
export function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const seconds = Number.parseInt(raw, 10);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds * 1000;
}

/**
 * How long to wait after a 429, from whichever of Discourse's two rate-limit
 * shapes this one is. The header is preferred because both shapes send it; the
 * JSON body's `extras.wait_seconds` is the fallback for the controller-level
 * limiter, and a `text/plain` body (the middleware's shape) simply has none.
 */
export async function rateLimitWaitMs(res: Response, signal?: AbortSignal): Promise<number> {
  const header = retryAfterMs(res.headers);
  if (header !== null) {
    void res.body?.cancel().catch(() => undefined);
    return header;
  }
  const body = (await readJsonBounded(res, { signal }).catch(() => null)) as {
    extras?: { wait_seconds?: unknown };
  } | null;
  const seconds = body?.extras?.wait_seconds;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  return RATE_LIMIT_FALLBACK_MS;
}
