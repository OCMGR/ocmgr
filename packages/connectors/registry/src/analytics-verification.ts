import { verificationFailure } from '@ocmgr/core';
import type { SinkOutcome } from '@ocmgr/pieces-host';

/** A refused key and a throttled project both return a retry outcome. */
export function analyticsVerificationFailure(
  kind: string,
  result: Exclude<SinkOutcome, { status: 'ok' }>,
) {
  if (result.status === 'skipped') return verificationFailure(kind, { status: result.code });
  if (result.credentialRefused) return verificationFailure(kind, undefined, 'refused');
  if (result.amplitudeThrottle || result.analyticsThrottle)
    return verificationFailure(kind, undefined, 'limit');
  return verificationFailure(kind, undefined, 'unavailable');
}
