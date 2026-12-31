import {
  fetchForKind,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { requestSignal, retryAfter, retryDecision } from './primitives.js';

export * from './primitives.js';
export * from './transient-html-body.js';

import { setTimeout } from 'node:timers/promises';
import { ConnectorRateLimitError, ConnectorRequestError } from '@ocmgr/core';

export interface ClientOptions {
  kind?: string;
  deferRateLimits?: boolean;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  maxRetries?: number;
}
export class ApiError extends Error {
  constructor(readonly status: number) {
    super(
      `Source API refused the request (HTTP ${status}). Check the credential and connection setup.`,
    );
  }
}
export interface ResponsePolicy {
  backoffSeconds?: number;
  retryAfterSeconds?: number;
  error?: string;
  /**
   * The body says "rate limited" whatever the status: Stack Exchange's
   * `throttle_violation` arrives as HTTP 400, a GraphQL `RATE_LIMITED` as 200.
   * Treated as a 429, so it is retried or deferred rather than reported as a
   * credential or permission fault.
   */
  rateLimited?: boolean;
}
export type InspectResponse = (data: Record<string, unknown>, response: Response) => ResponsePolicy;
export const seconds = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
/** No response bodies or credential-bearing URLs enter errors or logs. */
export class ApiClient {
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  constructor(
    readonly baseUrl: string,
    readonly headers: Record<string, string>,
    readonly options: ClientOptions = {},
    readonly pacing = 0,
    readonly inspect: InspectResponse = () => ({}),
  ) {
    this.fetcher = options.fetch ?? fetchForKind(options.kind ?? 'other');
    this.sleep =
      options.sleep ??
      (async (ms, signal) => {
        await setTimeout(ms, undefined, { signal });
      });
  }
  async request<T>(
    path: string,
    params: Record<string, string | number> = {},
    signal?: AbortSignal,
    body?: unknown,
  ): Promise<T> {
    const url = new URL(this.baseUrl.replace(/\/$/, '') + path);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      if (this.pacing) await this.sleep(this.pacing, signal);
      let response: Response;
      try {
        response = await this.fetcher(url, {
          headers: {
            ...this.headers,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: requestSignal(signal, 30_000),
          redirect: 'error',
          ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
        });
      } catch (error) {
        signal?.throwIfAborted();
        throw new ConnectorRequestError(
          'network',
          'Source API could not be reached. Check baseUrl and retry.',
          refusedDestination(error),
        );
      }
      let data: unknown;
      try {
        data = await readJsonBounded(response);
      } catch (error) {
        signal?.throwIfAborted();
        if (response.ok && error instanceof ResponseBodyTimeoutError)
          throw new ConnectorRequestError('network', 'Source API response broke off. Retry.');
        if (response.ok)
          throw new ConnectorRequestError('response', 'Source API returned unreadable JSON.');
        // Proxies commonly return HTML; retain HTTP status and retry headers.
        data = null;
      }
      const wrapper =
        data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
      const policy = this.inspect(wrapper, response);
      const backoff = policy.backoffSeconds ?? 0;
      const retry = Math.max(
        policy.retryAfterSeconds ?? 0,
        retryAfter(response.headers.get('Retry-After'), {
          numeric: 'coerce',
          missing: 0,
          // A malformed header contributes no delay; it must not turn the
          // provider's body/backoff delay into NaN through Math.max.
          invalid: 0,
          min: 0,
          max: Number.POSITIVE_INFINITY,
          now: Date.now,
        }),
      );
      const delay = Math.max(retry, backoff) || 1;
      const decision = retryDecision(policy.rateLimited ? 429 : response.status, attempt, delay, {
        statuses: [429],
        maxRetries: this.options.maxRetries ?? 3,
        // A body-declared limit can name a wait of hours (Stack Exchange's runs
        // to the next day); that belongs to the queue, not a held worker.
        maxInlineSeconds: policy.rateLimited ? 60 : Number.POSITIVE_INFINITY,
        defer: this.options.deferRateLimits === true,
        exhausted: 'stop',
      });
      if (decision === 'defer') throw new ConnectorRateLimitError(delay);
      if (decision === 'retry') {
        await this.sleep(delay * 1000, signal);
        continue;
      }
      if (policy.rateLimited) throw new ConnectorRateLimitError(delay);
      if (!response.ok) throw new ApiError(response.status);
      // Wait before returning so a provider's delay survives page/client boundaries.
      if (backoff) await this.sleep(backoff * 1000, signal);
      if (policy.error) throw new Error(policy.error);
      if (Array.isArray(wrapper.errors) && wrapper.errors.length) {
        throw new Error(
          'Source API rejected the request. Check access permissions and connection setup.',
        );
      }
      return data as T;
    }
  }
}
