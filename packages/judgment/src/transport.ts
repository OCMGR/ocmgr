import { policyFetch, readTextBounded } from '@ocmgr/egress';
/**
 * One HTTPS call to a judgment provider: two attempts, a six-second timeout each,
 * `Retry-After` honoured and capped at thirty seconds.
 *
 * Modelled on `packages/enrichment/core`'s `providerRequest` and different from
 * it in exactly two ways: the credential is a bearer token rather than an
 * `x-api-key` header, and a refusal that retrying can fix is retried here
 * rather than by a job, because a judgment has no cache to poison — the
 * caller is holding a batch of pairs and either gets an answer within the
 * budget or leaves the rows unjudged. Each error says whether the provider
 * answered (`JudgmentError.refundable`), which decides whether the caller gives
 * the call's unit of the monthly cap back.
 */
import { JudgmentError, type JudgmentOptions } from './types.js';

export const DEFAULT_TIMEOUT_MS = 6_000;
export const DEFAULT_ATTEMPTS = 2;
export const MAX_RETRY_AFTER_MS = 30_000;
const MAX_BODY_BYTES = 1024 * 1024;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Seconds from a `Retry-After`, as seconds or as an HTTP date.
 *
 * `undefined` when the header is absent, which matters: the caller waits a
 * second before its one retry rather than the minute a made-up default would
 * imply. A provider having a bad afternoon must not hold a match open while
 * this side waits out a number nobody sent.
 */
export function retryAfterSeconds(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : (Date.parse(raw) - Date.now()) / 1000;
  if (!Number.isFinite(seconds)) return undefined;
  return Math.max(1, Math.min(86400, Math.ceil(seconds)));
}

/** One attempt: no retries, no interpretation of the body beyond JSON. */
export async function requestJson(
  method: 'GET' | 'POST',
  origin: string,
  path: string,
  apiKey: string,
  body: unknown,
  options: JudgmentOptions,
): Promise<unknown> {
  // Never sent: nothing reached the provider, so nothing was answered.
  if (!apiKey) throw new JudgmentError('http', 401, undefined, true);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.protocol !== 'https:')
      throw new JudgmentError('invalid_response', undefined, undefined, true);
    let response: Response;
    try {
      response = await (options.fetch ?? policyFetch)(url, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: abort.signal,
      });
    } catch {
      // No response: a refused connection, DNS, or the timeout before headers.
      throw new JudgmentError('network', undefined, undefined, true);
    }
    if (response.status === 429) {
      // Cleanup may never settle; the known refusal must still reach retries
      // within this attempt's budget.
      void response.body?.cancel().catch(() => undefined);
      throw new JudgmentError(
        'rate_limit',
        429,
        retryAfterSeconds(response.headers.get('retry-after')),
      );
    }
    if (response.status >= 300) {
      // 529 is TypeSafe's "overloaded"; it carries a Retry-After often enough
      // to be worth reading, and the caller retries it like a rate limit.
      void response.body?.cancel().catch(() => undefined);
      // A 5xx is the provider failing to answer the question; a 4xx is an answer.
      throw new JudgmentError(
        'http',
        response.status,
        response.status >= 500 ? retryAfterSeconds(response.headers.get('retry-after')) : undefined,
        response.status >= 500,
      );
    }
    const text = await readTextBounded(response, {
      maxBytes: MAX_BODY_BYTES,
      signal: abort.signal,
    });
    try {
      return JSON.parse(text);
    } catch {
      throw new JudgmentError('invalid_response');
    }
  } catch (error) {
    // A classification already made stands, and is checked before the abort:
    // a 429 whose body is still being cancelled when the timer fires is a rate
    // limit carrying its `Retry-After`, not a network failure that forgot it.
    if (error instanceof JudgmentError) throw error;
    // The response had started: a timeout while reading its body is still a
    // network failure to retry, but the provider answered, so it is charged.
    if (abort.signal.aborted) throw new JudgmentError('network');
    throw new JudgmentError('invalid_response');
  } finally {
    clearTimeout(timer);
  }
}

/** `requestJson` with retries: the caller sees one failure across attempts. */
export async function requestJsonWithRetries(
  method: 'GET' | 'POST',
  origin: string,
  path: string,
  apiKey: string,
  body: unknown,
  options: JudgmentOptions,
): Promise<unknown> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const cap = options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  const sleep = options.sleep ?? wait;
  let last: JudgmentError = new JudgmentError('network', undefined, undefined, true);
  /** Whether any attempt was answered with something that keeps its charge. */
  let answered = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await requestJson(method, origin, path, apiKey, body, options);
    } catch (error) {
      if (!(error instanceof JudgmentError)) throw error;
      answered = answered || !error.refundable;
      // A 429 then a dropped connection is one call the provider answered.
      last =
        error.refundable && answered
          ? new JudgmentError(error.kind, error.status, error.retryAfterSeconds, false)
          : error;
      const retryable =
        error.kind === 'network' ||
        error.kind === 'rate_limit' ||
        (error.kind === 'http' && (error.status ?? 0) >= 500);
      if (!retryable || attempt === attempts) throw last;
      // A wait longer than the cap is not waited out: the run has a budget and
      // a judgment nobody is waiting for is cheaper than a match that stalls.
      const delay = Math.min(cap, (error.retryAfterSeconds ?? 1) * 1000);
      await sleep(delay);
    }
  }
  throw last;
}
