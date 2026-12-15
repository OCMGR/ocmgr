import type { Connector } from '@ocmgr/core';
import {
  AmplitudeConnectionConfig,
  amplitudeDeletionStatus,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { z } from 'zod';
import { analyticsVerificationFailure } from './analytics-verification.js';

const setup = sinkMappingById('amplitude').sink.setup;
if (!setup) throw new Error('The reviewed Amplitude mapping requires setup');

/** A vault-only credential holder. There is no ingestion or environment fallback. */
export const amplitudeConnector: Connector<z.infer<typeof AmplitudeConnectionConfig>, null> = {
  name: 'amplitude',
  source: 'generic',
  configSchema: AmplitudeConnectionConfig,
  cursorSchema: z.null(),
  setup,
  async verify(ctx) {
    const today = ctx.now().slice(0, 10);
    const outcome = await amplitudeDeletionStatus(
      {
        region: ctx.config.region,
        apiKey: ctx.credentials.apiKey ?? '',
        secretKey: ctx.credentials.secretKey ?? '',
      },
      today,
      today,
    );
    return {
      ok: outcome.status === 'ok',
      message:
        outcome.status === 'ok'
          ? 'Amplitude project credentials accepted; no user created.'
          : analyticsVerificationFailure('amplitude', outcome),
      details: {},
    };
  },
  async discover() {
    return { streams: [] };
  },
  async backfill() {
    throw new Error('Amplitude is write-only. Use sink backfill.');
  },
};
