import { setTimeout } from 'node:timers/promises';
import { retryAfter } from '@ocmgr/connector-http';
import { ConnectorRateLimitError } from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyLimitError,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { LUMA_API_URL } from './config.js';

export interface ClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRetries?: number;
  timeoutMs?: number;
  deferRateLimits?: boolean;
}
export class LumaApiError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
    options?: ErrorOptions,
  ) {
    super(
      `Luma request failed: ${code} (HTTP ${status}).${status === 401 || status === 403 ? ' Check the calendar API key and Luma Plus subscription.' : ''}`,
      options,
    );
    this.name = 'LumaApiError';
  }
}
/** Fixed vendor origin; test injection is code-only, never connection configuration. */
export class LumaClient {
  constructor(
    private readonly apiKey: string,
    private readonly options: ClientOptions = {},
  ) {}
  async get(
    path: string,
    params: Record<string, string | number | undefined> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!path.startsWith('/v1/') && !path.startsWith('/v2/'))
      throw new LumaApiError('invalid_path');
    const url = new URL(LUMA_API_URL + path);
    for (const [k, v] of Object.entries(params))
      if (v !== undefined) url.searchParams.set(k, String(v));
    const sleep =
      this.options.sleep ??
      (async (ms, abort) => {
        await setTimeout(ms, undefined, { signal: abort });
      });
    const retries = this.options.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      // Across page/client boundaries as well as within one page: 200/min calendar budget.
      await sleep(350, signal);
      const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 30_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await (this.options.fetch ?? policyFetch)(url, {
          headers: { 'x-luma-api-key': this.apiKey, accept: 'application/json' },
          redirect: 'error',
          signal: requestSignal,
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (attempt >= retries) throw new LumaApiError('network', 0, refusedDestination(error));
        await sleep(2000 * 2 ** attempt, signal);
        continue;
      }
      if (response.status === 429) {
        const delay = retryAfter(response.headers.get('retry-after'), {
          numeric: 'coerce',
          missing: 60,
          invalid: 60,
          min: 1,
          max: Number.POSITIVE_INFINITY,
          now: Date.now,
        });
        void response.body?.cancel().catch(() => undefined);
        if (this.options.deferRateLimits) throw new ConnectorRateLimitError(delay);
        if (attempt >= retries) throw new LumaApiError('too_many_requests', 429);
        await sleep(delay * 1000, signal);
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status >= 500 && attempt < retries) {
          await sleep(2000 * 2 ** attempt, signal);
          continue;
        }
        throw new LumaApiError(`http_${response.status}`, response.status);
      }
      try {
        return await readJsonBounded(response, { signal: requestSignal });
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ResponseBodyLimitError)
          throw new LumaApiError('response_too_large', response.status);
        if (error instanceof ResponseBodyTimeoutError) {
          if (attempt >= retries) throw new LumaApiError('network', response.status);
          await sleep(2000 * 2 ** attempt, signal);
          continue;
        }
        throw new LumaApiError('invalid_json', response.status);
      }
    }
  }
}
