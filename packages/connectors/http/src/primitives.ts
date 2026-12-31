import { ConnectorRequestError } from '@ocmgr/core';
import { ResponseBodyTimeoutError, readTextBounded } from '@ocmgr/egress';
/** Transport mechanics shared by clients whose retry policies deliberately differ. */
export function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export interface RetryAfterPolicy {
  numeric: 'coerce' | 'decimal';
  missing: number;
  invalid: number;
  min: number;
  max: number;
  now: () => number;
}
export function retryAfter(raw: string | null, policy: RetryAfterPolicy): number {
  const numeric =
    raw !== null &&
    (policy.numeric === 'coerce' ? Number.isFinite(Number(raw)) : /^\d+(\.\d+)?$/.test(raw));
  const value = numeric
    ? Number(raw)
    : raw
      ? (Date.parse(raw) - policy.now()) / 1000
      : policy.missing;
  return Number.isFinite(value)
    ? Math.min(policy.max, Math.max(policy.min, value))
    : policy.invalid;
}

export interface RetryPolicy {
  statuses: readonly number[];
  maxRetries: number;
  maxInlineSeconds: number;
  defer: boolean;
  exhausted: 'defer' | 'stop';
}
export function retryDecision(
  status: number,
  attempt: number,
  delay: number,
  policy: RetryPolicy,
): 'retry' | 'defer' | 'stop' {
  if (!policy.statuses.includes(status)) return 'stop';
  if (policy.defer || delay > policy.maxInlineSeconds) return 'defer';
  return attempt < policy.maxRetries ? 'retry' : policy.exhausted;
}

/** Keep body contents out of read and decode errors. */
export async function readBounded<T>(
  response: Response,
  options: {
    maxBytes: number;
    emptyMessage: string;
    invalidMessage: string;
  },
  decode: (body: string) => T,
): Promise<T> {
  if (!response.body) throw new Error(options.emptyMessage);
  try {
    return decode(await readTextBounded(response, { maxBytes: options.maxBytes }));
  } catch (error) {
    if (error instanceof ResponseBodyTimeoutError)
      throw new ConnectorRequestError('network', 'Source response broke off.');
    throw new Error(options.invalidMessage);
  }
}
