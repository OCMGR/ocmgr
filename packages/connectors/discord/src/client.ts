import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { type ClientOptions, ApiClient as HttpClient, seconds } from '@ocmgr/connector-http';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { policyFetch } from '@ocmgr/egress';

// One process-wide budget for the shared bot, never one per connection. Other
// worker processes also obey Discord's global 429 and Retry-After responses.
interface BotBudget {
  next: number;
  globalUntil: number;
  turn: Promise<void>;
}
const budgets = new Map<string, BotBudget>();

export { ApiError, type ClientOptions } from '@ocmgr/connector-http';

export class ApiClient extends HttpClient {
  private readonly sharedBudget: BotBudget | undefined;
  constructor(
    baseUrl: string,
    headers: Record<string, string>,
    options: ClientOptions = {},
    pacing = 0,
    shared: boolean | 'broker' = false,
  ) {
    const key = createHash('sha256')
      .update(headers.Authorization ?? '')
      .digest('hex');
    const budget = shared
      ? (budgets.get(key) ?? { next: 0, globalUntil: 0, turn: Promise.resolve() })
      : undefined;
    if (budget) budgets.set(key, budget);
    const sleep =
      options.sleep ??
      (async (ms: number, signal?: AbortSignal) => {
        await setTimeout(ms, undefined, { signal });
      });
    const fetcher = options.fetch ?? policyFetch;
    super(
      baseUrl,
      headers,
      {
        ...options,
        ...(budget
          ? {
              fetch: async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
                // Reserve dispatch slots in order, not before a global wait:
                // otherwise every waiting connection wakes at the same deadline.
                const previous = budget.turn;
                let release = () => {};
                budget.turn = new Promise<void>((resolve) => {
                  release = resolve;
                });
                await previous;
                try {
                  const now = Date.now();
                  let target = Math.max(now, budget.next, budget.globalUntil);
                  if (target > now) await sleep(target - now, init?.signal ?? undefined);
                  while (budget.globalUntil > target) {
                    const next = budget.globalUntil;
                    await sleep(next - Math.max(Date.now(), target), init?.signal ?? undefined);
                    target = next;
                  }
                  budget.next = Math.max(Date.now(), target) + 20;
                } finally {
                  release();
                }
                return fetcher(url, init);
              },
            }
          : {}),
      },
      pacing,
      (data, response) => {
        // Only Discord's own 403/404 can signal a lost guild or a missing channel.
        // Control also returns 403 for an unverified claim or a bad signature.
        if (
          shared === 'broker' &&
          [403, 404].includes(response.status) &&
          data.error !== 'Discord request failed'
        )
          throw new Error(
            'Control could not confirm Discord access. Check the shared app configuration.',
          );
        if (
          budget &&
          response.status === 429 &&
          (data.global === true || response.headers.get('X-RateLimit-Global') === 'true')
        )
          budget.globalUntil = Math.max(
            budget.globalUntil,
            Date.now() +
              (Math.max(seconds(data.retry_after), seconds(response.headers.get('Retry-After'))) ||
                1) *
                1000,
          );
        return {
          retryAfterSeconds: seconds(data.retry_after),
          backoffSeconds:
            response.headers.get('X-RateLimit-Remaining') === '0'
              ? seconds(response.headers.get('X-RateLimit-Reset-After'))
              : 0,
        };
      },
    );
    this.sharedBudget = budget;
  }
  override async request<T>(
    path: string,
    params: Record<string, string | number> = {},
    signal?: AbortSignal,
    body?: unknown,
  ): Promise<T> {
    const delay = (this.sharedBudget?.globalUntil ?? 0) - Date.now();
    if (delay > 0 && this.options.deferRateLimits) throw new ConnectorRateLimitError(delay / 1000);
    return super.request<T>(path, params, signal, body);
  }
}
