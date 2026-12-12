import { type ClientOptions, ApiClient as HttpClient, seconds } from '@ocmgr/connector-http';

export { ApiError, type ClientOptions } from '@ocmgr/connector-http';

function throttleSeconds(message: unknown): number {
  const match = typeof message === 'string' ? /available in (\d+) seconds?/.exec(message) : null;
  return match ? Math.max(1, Number(match[1])) : 60;
}

export class ApiClient extends HttpClient {
  constructor(
    baseUrl: string,
    headers: Record<string, string>,
    options: ClientOptions = {},
    pacing = 0,
  ) {
    super(baseUrl, headers, options, pacing, (data) => ({
      backoffSeconds: seconds(data.backoff),
      // `throttle_violation` (error_id 502) is a rate limit, sent as HTTP 400
      // with the wait only in its message; it is not a credential problem.
      ...(data.error_id === 502
        ? { rateLimited: true, retryAfterSeconds: throttleSeconds(data.error_message) }
        : data.error_id !== undefined
          ? {
              error:
                'Source API rejected the request. Check access permissions and connection setup.',
            }
          : data.quota_remaining === 0
            ? { error: 'Stack Exchange daily quota exhausted. Retry after the daily quota resets.' }
            : {}),
    }));
  }
}
