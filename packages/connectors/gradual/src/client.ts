import { setTimeout as delay } from 'node:timers/promises';
import { type ConnectorContext, ConnectorRateLimitError, ConnectorRequestError } from '@ocmgr/core';
import {
  policyFetch,
  ResponseBodyTimeoutError,
  readJsonBounded,
  refusedDestination,
} from '@ocmgr/egress';
import { GRADUAL_API_URL, type GradualConfig } from './config.js';

export interface GradualOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
}
export class GradualApiError extends Error {
  constructor(
    readonly status: number,
    readonly cursorInvalid = false,
  ) {
    super(
      `Gradual API returned HTTP ${status}${cursorInvalid ? '; restart the change feed from its last checkpoint' : ''}`,
    );
  }
}
export class GradualClient {
  private nextRequestAt = 0;
  constructor(
    private readonly ctx: ConnectorContext<GradualConfig>,
    private readonly options: GradualOptions = {},
  ) {
    const saved = ctx.pieceStore?.['gradual:nextRequestAt'];
    const now = options.now?.() ?? Date.now();
    this.nextRequestAt =
      typeof saved === 'number' && Number.isFinite(saved) ? Math.min(saved, now + 86400_000) : 0;
  }
  checkpoint(): number {
    return this.nextRequestAt;
  }
  async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const { clientId, clientSecret } = this.ctx.credentials;
    if (!clientId || !clientSecret)
      throw new Error('Gradual requires clientId and clientSecret in the connection vault');
    const url = new URL(path, GRADUAL_API_URL);
    if (
      url.origin !== new URL(GRADUAL_API_URL).origin ||
      !url.pathname.startsWith('/public-api/v1/')
    )
      throw new Error('Invalid Gradual API path');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const now = this.options.now ?? Date.now;
    const sleep =
      this.options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: this.ctx.signal }));
    for (let attempt = 0; ; attempt++) {
      this.ctx.signal?.throwIfAborted();
      if (this.nextRequestAt > now()) {
        const wait = this.nextRequestAt - now();
        if (wait > 60_000 || (this.ctx.deferRateLimits && wait > 1000))
          throw new ConnectorRateLimitError(Math.min(86400, Math.ceil(wait / 1000)));
        await sleep(wait);
      }
      this.nextRequestAt = now() + 1000; // All operations here are Medium-tier reads.
      const timeout = AbortSignal.timeout(30_000);
      let response: Response;
      try {
        response = await (this.options.fetch ?? policyFetch)(url, {
          headers: {
            authorization: `Bearer ${clientSecret}`,
            'x-client-id': clientId,
            accept: 'application/json',
          },
          redirect: 'error',
          signal: this.ctx.signal ? AbortSignal.any([this.ctx.signal, timeout]) : timeout,
        });
      } catch (error) {
        throw new ConnectorRequestError(
          'network',
          'Gradual request failed; check source connectivity and credentials',
          refusedDestination(error),
        );
      }
      const daily = response.headers.get('x-ratelimit-daily-remaining');
      const reset = (header: string) => {
        const value = Number(response.headers.get(header)) * 1000;
        return Number.isFinite(value) ? Math.min(value, now() + 86400_000) : 0;
      };
      const dailyReset = reset('x-ratelimit-daily-reset');
      const burstReset = reset('x-ratelimit-reset');
      if (response.headers.get('x-ratelimit-remaining') === '0' && burstReset > now())
        this.nextRequestAt = Math.max(this.nextRequestAt, burstReset);
      if (daily === '0' && dailyReset > now()) this.nextRequestAt = dailyReset;
      if (response.ok) return readJson(response);
      if (response.status === 429 || response.status >= 500) {
        const raw = response.headers.get('retry-after');
        const seconds =
          raw && /^\d+(\.\d+)?$/.test(raw)
            ? Number(raw)
            : raw
              ? (Date.parse(raw) - now()) / 1000
              : 2 ** attempt;
        const wait = Math.min(
          86400,
          Math.max(
            1,
            Number.isFinite(seconds) ? seconds : 2 ** attempt,
            daily === '0' && dailyReset > now() ? (dailyReset - now()) / 1000 : 0,
          ),
        );
        void response.body?.cancel().catch(() => undefined);
        if (this.ctx.deferRateLimits || wait > 60) throw new ConnectorRateLimitError(wait);
        if (attempt >= (this.options.maxRetries ?? 3)) throw new GradualApiError(response.status);
        await sleep(wait * 1000);
        continue;
      }
      // Inspect only the documented cursor error, never propagate a response body containing secrets/PII.
      const body: unknown =
        response.status === 400 ? await readJson(response).catch(() => null) : null;
      if (response.status !== 400) void response.body?.cancel().catch(() => undefined);
      const cursorInvalid =
        response.status === 400 &&
        body !== null &&
        typeof body === 'object' &&
        'message' in body &&
        typeof body.message === 'string' &&
        body.message.startsWith('invalid cursor');
      throw new GradualApiError(response.status, cursorInvalid);
    }
  }
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body)
    throw new ConnectorRequestError('response', 'Gradual API returned an empty response.');
  try {
    return await readJsonBounded(response, { maxBytes: 4 * 1024 * 1024 });
  } catch (error) {
    if (error instanceof ResponseBodyTimeoutError)
      throw new ConnectorRequestError('network', 'Gradual API response broke off.');
    throw new ConnectorRequestError('response', 'Gradual API returned invalid or oversized JSON.');
  }
}
