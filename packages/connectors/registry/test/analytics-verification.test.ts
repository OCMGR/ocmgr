import { expect, it } from 'vitest';
import { analyticsVerificationFailure } from '../src/analytics-verification.js';

it('separates refused keys, quota waits and outages without displaying adapter text', () => {
  const retry = { status: 'retry', seconds: 60, reason: 'private-provider-detail' } as const;
  const denied = analyticsVerificationFailure('segment', {
    ...retry,
    paced: true,
    credentialRefused: true,
  });
  expect(denied).toContain('public API token');
  expect(denied).not.toContain('private-provider-detail');
  expect(
    analyticsVerificationFailure('amplitude', { ...retry, amplitudeThrottle: 'project' }),
  ).toContain('limiting requests');
  expect(
    analyticsVerificationFailure('mixpanel', { ...retry, analyticsThrottle: 'project' }),
  ).toContain('limiting requests');
  expect(analyticsVerificationFailure('posthog-analytics', retry)).toContain(
    'temporarily unavailable',
  );
});
