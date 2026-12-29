import type { ConnectorContext } from '@ocmgr/core';
import { analyticsAdapter } from '@ocmgr/pieces-host';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mixpanelConnector,
  posthogAnalyticsConnector,
  segmentConnector,
} from '../src/analytics.js';
import { analyticsVerificationFailure } from '../src/analytics-verification.js';

afterEach(() => vi.restoreAllMocks());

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

it.each([
  [
    'posthog',
    posthogAnalyticsConnector,
    'Personal API key accepted. The project API key was not checked.',
  ],
  ['mixpanel', mixpanelConnector, 'GDPR token accepted. Event import was not checked.'],
  ['segment', segmentConnector, 'Public API token accepted. The write key was not checked.'],
])('says which %s key was checked and what was not', async (id, connector, message) => {
  vi.spyOn(analyticsAdapter(id), 'verify').mockResolvedValue({ status: 'ok', response: null });
  const ctx = {
    config: {},
    credentials: {},
    now: () => '2026-12-29T00:00:00.000Z',
  } as unknown as ConnectorContext<never>;
  expect(await connector.verify(ctx)).toEqual({ ok: true, message, details: {} });
});
