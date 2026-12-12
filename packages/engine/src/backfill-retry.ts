/** Internal handoff; carries no provider text or credentials into the job queue. */
export class DeferredBackfillError extends Error {
  constructor(
    readonly ingestRunId: string,
    readonly retryAfterSeconds: number,
    /** Only a provider refusal spends one of this walk's bounded deferrals. */
    readonly providerDeferral = true,
    /** An internal monthly allowance resets at this instant, independent of job timing. */
    readonly resetAt?: number,
  ) {
    super('Backfill is waiting for the provider request limit.');
    this.name = 'DeferredBackfillError';
  }
}

/** Shared classification for queue scheduling and truthful ingest-run status. */
export function backfillRetryDelay(error: unknown, now: number, depth = 0): number | null {
  if (!(error instanceof Error) || depth > 6) return null;
  const bounded = (seconds: number) => Math.min(86_400, Math.max(1, seconds));
  const value = error as Error & {
    status?: number;
    retryAfterSeconds?: number;
    response?: { headers?: Record<string, string> };
  };
  if (typeof value.retryAfterSeconds === 'number' && Number.isFinite(value.retryAfterSeconds))
    return bounded(value.retryAfterSeconds);
  if (value.status === 429) {
    const raw = value.response?.headers?.['retry-after'];
    // A wrapper (ConnectorError copies its cause's status)
    // carries the 429 without the response; the cause's Retry-After decides.
    if (raw === undefined && value.cause !== undefined) {
      const inner = backfillRetryDelay(value.cause, now, depth + 1);
      if (inner !== null) return inner;
    }
    const seconds = raw === undefined ? 60 : Number(raw);
    return Number.isFinite(seconds)
      ? bounded(seconds)
      : bounded((Date.parse(raw ?? '') - now) / 1000 || 60);
  }
  return value.cause === undefined ? null : backfillRetryDelay(value.cause, now, depth + 1);
}
