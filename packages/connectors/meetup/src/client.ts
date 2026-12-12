import { type ClientOptions, ApiClient as HttpClient } from '@ocmgr/connector-http';

export { ApiError, type ClientOptions } from '@ocmgr/connector-http';

/**
 * Meetup reports its points budget being spent as a GraphQL error,
 * `extensions.code: 'RATE_LIMITED'` with a `resetAt`, rather than as a 429.
 * Generic error handling would fail a queued run as an access error instead
 * of deferring it to the reset.
 */
function rateLimit(data: Record<string, unknown>): { retryAfterSeconds: number } | undefined {
  if (!Array.isArray(data.errors)) return undefined;
  for (const error of data.errors) {
    const extensions =
      error && typeof error === 'object' ? (error as { extensions?: unknown }).extensions : null;
    if (!extensions || typeof extensions !== 'object') continue;
    const { code, resetAt } = extensions as { code?: unknown; resetAt?: unknown };
    if (code !== 'RATE_LIMITED') continue;
    const reset = typeof resetAt === 'string' ? Date.parse(resetAt) : Number.NaN;
    return {
      retryAfterSeconds: Number.isFinite(reset)
        ? Math.min(86400, Math.max(1, Math.ceil((reset - Date.now()) / 1000)))
        : 60,
    };
  }
  return undefined;
}

export class ApiClient extends HttpClient {
  constructor(
    baseUrl: string,
    headers: Record<string, string>,
    options: ClientOptions = {},
    pacing = 0,
  ) {
    super(baseUrl, headers, options, pacing, (data) => {
      const limited = rateLimit(data);
      return limited ? { rateLimited: true, ...limited } : {};
    });
  }
}
