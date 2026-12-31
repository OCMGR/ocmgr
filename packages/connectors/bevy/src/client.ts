import { setTimeout as wait } from 'node:timers/promises';
import { ConnectorRateLimitError, ConnectorRequestError } from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import type { BevyConfig } from './config.js';

export interface BevyClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
}
export class BevyApiError extends Error {
  constructor(readonly status: number) {
    super(
      `Bevy API returned HTTP ${status}. Check the HQ administrator key and tenant resource paths.`,
    );
  }
}
export class BevyClient {
  requests = 0;
  constructor(
    private readonly config: BevyConfig,
    private readonly key: string,
    private readonly options: BevyClientOptions = {},
    private readonly signal?: AbortSignal,
    private readonly deferRateLimits = false,
  ) {
    if (!key) throw new Error('Bevy requires an HQ administrator apiKey in the connection vault.');
  }
  async get(path: string, page: number): Promise<unknown> {
    const url = new URL(path, this.config.baseUrl);
    if (url.origin !== new URL(this.config.baseUrl).origin || !url.pathname.startsWith('/api/'))
      throw new Error('Invalid Bevy API path.');
    url.searchParams.set('page', String(page));
    url.searchParams.set('page_size', String(this.config.pageSize));
    // Offset pagination needs a stable order between requests.
    // `config.ordering` explains the choice.
    if (this.config.ordering) url.searchParams.set('ordering', this.config.ordering);
    const sleep = this.options.sleep ?? ((ms, signal) => wait(ms, undefined, { signal }));
    for (let attempt = 0; ; attempt++) {
      this.signal?.throwIfAborted();
      this.requests++;
      let response: Response;
      try {
        response = await (this.options.fetch ?? policyFetch)(url, {
          headers: {
            authorization: `Token ${this.key}`,
            accept: `application/json; version=${this.config.apiVersion}`,
          },
          redirect: 'error',
          signal: this.signal
            ? AbortSignal.any([this.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        });
      } catch (error) {
        // An abort is the caller's decision and must propagate as one rather
        // than becoming "check your credentials"; a timeout and a DNS or
        // connection failure are different things to an operator, so the
        // cause is named. The vendor's own body is never echoed.
        if (error instanceof Error && error.name === 'AbortError') throw error;
        const timeout = error instanceof Error && error.name === 'TimeoutError';
        const cause = timeout ? 'timed out after 30s' : 'could not reach the host';
        throw new ConnectorRequestError(
          timeout ? 'timeout' : 'network',
          `Bevy request failed (${cause}); check source connectivity and credentials.`,
          refusedDestination(error),
        );
      }
      if (response.status === 429 || response.status >= 500) {
        const raw = response.headers.get('retry-after');
        const numeric = raw === null ? Number.NaN : Number(raw);
        const at = this.options.now?.() ?? Date.now();
        const requested = Number.isFinite(numeric)
          ? Math.max(1, numeric)
          : raw && Number.isFinite(Date.parse(raw))
            ? Math.max(1, Math.ceil((Date.parse(raw) - at) / 1000))
            : response.status === 429
              ? 60
              : 2 ** (attempt + 1);
        const seconds = Math.min(86400, requested);
        void response.body?.cancel().catch(() => undefined);
        if (this.deferRateLimits) throw new ConnectorRateLimitError(seconds);
        if (attempt >= (this.options.maxRetries ?? 2)) {
          if (response.status === 429) throw new ConnectorRateLimitError(seconds);
          throw new BevyApiError(response.status);
        }
        // Long vendor waits belong to the queue, not an occupied HTTP worker.
        if (seconds > 60) throw new ConnectorRateLimitError(seconds);
        // Up to 60s: a cancelled run must not hold its slot that long.
        await sleep(seconds * 1000, this.signal);
        this.signal?.throwIfAborted();
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new BevyApiError(response.status);
      }
      return readJson(response);
    }
  }
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body)
    throw new ConnectorRequestError('response', 'Bevy API returned an empty response.');
  try {
    return await readJsonBounded(response, { maxBytes: 4 * 1024 * 1024 });
  } catch (error) {
    if (error instanceof ResponseBodyTimeoutError)
      throw new ConnectorRequestError('network', 'Bevy API response broke off.');
    throw new ConnectorRequestError('response', 'Bevy API returned invalid or oversized JSON.');
  }
}
