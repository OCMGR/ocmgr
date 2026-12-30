import { verificationFailure } from '@ocmgr/core';
import type { SinkOutcome } from '@ocmgr/pieces-host';

/** A refused key and a throttled project both return a retry outcome. */
export function analyticsVerificationFailure(
  kind: string,
  result: Exclude<SinkOutcome, { status: 'ok' }>,
) {
  // HTTP 200 without the vendor's own body, such as a sign-in page.
  if (result.status === 'skipped' && result.code === 200)
    return verificationFailure(kind, undefined, 'response');
  if (result.status === 'skipped') return verificationFailure(kind, { status: result.code });
  if (result.credentialRefused) return verificationFailure(kind, undefined, 'refused');
  if (result.amplitudeThrottle || result.analyticsThrottle)
    return verificationFailure(kind, undefined, 'limit');
  return verificationFailure(kind, undefined, 'unavailable');
}
