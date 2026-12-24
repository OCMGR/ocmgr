/** Vault-only, write-only analytics connections. No ingestion or environment fallback. */
import type { Connector } from '@ocmgr/core';
import {
  analyticsAdapter,
  analyticsNotice,
  MixpanelConnectionConfig,
  PostHogConnectionConfig,
  SegmentConnectionConfig,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { z } from 'zod';
import { analyticsVerificationFailure } from './analytics-verification.js';

function connector<T extends Record<string, unknown>>(
  id: string,
  configSchema: z.ZodType<T>,
): Connector<T, null> {
  const adapter = analyticsAdapter(id);
  const setup = sinkMappingById(id).sink.setup;
  if (!setup) throw new Error('Reviewed analytics mapping requires setup');
  return {
    name: adapter.connectionKind,
    source: 'generic',
    configSchema,
    cursorSchema: z.null(),
    setup,
    async verify(ctx) {
      const result = await adapter.verify({
        config: ctx.config,
        credentials: ctx.credentials,
        now: () => new Date(ctx.now()),
      });
      return {
        ok: result.status === 'ok',
        message:
          result.status === 'ok'
            ? (analyticsNotice(result) ??
              `${id} read-only access check passed. ${setup.verify.description}`)
            : analyticsVerificationFailure(adapter.connectionKind, result),
        details: {},
      };
    },
    async discover() {
      return { streams: [] };
    },
    async backfill() {
      throw new Error('Analytics connections are write-only. Use sink backfill.');
    },
  };
}
export const segmentConnector = connector('segment', SegmentConnectionConfig);
export const mixpanelConnector = connector('mixpanel', MixpanelConnectionConfig);
export const posthogAnalyticsConnector = connector('posthog', PostHogConnectionConfig);
