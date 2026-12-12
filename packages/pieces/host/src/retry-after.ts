/** Bounded backoff for both native HTTP responses and piece response envelopes. */
export function readRetryAfterSeconds(
  headers: Headers | Record<string, unknown>,
  now = Date.now(),
): number {
  const raw =
    headers instanceof Headers
      ? headers.get('retry-after')
      : Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1];
  if (typeof raw !== 'string' && typeof raw !== 'number') return 60;
  const numeric = Number(raw);
  const seconds = Number.isNaN(numeric) ? (Date.parse(String(raw)) - now) / 1000 : numeric;
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(86400, Math.ceil(seconds)) : 60;
}
