/** Eight consecutive misses yield to other work; the ninth attempt waits so
 * a continuously busy workspace cannot starve this job. */
export const MATCHER_BUSY_DEFERRALS = 8;

export class MatcherBusyError extends Error {
  constructor() {
    super('Matcher mutex is held; retry in a fresh transaction');
    this.name = 'MatcherBusyError';
  }
}

/** Any exhausted or released parked job makes its entire coalesced batch wait.
 * Key parking already replaced the original job; its released continuation
 * must finish without producing another set of replacement jobs. */
export function matcherMustWait(
  payloads: readonly { busyDeferrals?: number | undefined; parked?: boolean | undefined }[],
): boolean {
  return payloads.some(
    (p) => p.parked === true || (p.busyDeferrals ?? 0) >= MATCHER_BUSY_DEFERRALS,
  );
}

/** Milliseconds, inclusive. The queue accepts fractional seconds. */
export function matcherBusyDelay(): number {
  return 50 + Math.floor(Math.random() * 201);
}
