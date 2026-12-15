import type { Connector } from '@ocmgr/core';
import { verificationFailure, verificationGuidance } from '@ocmgr/core';
import { BigQueryConnectionConfig, invokeBigQuery, sinkMappingById } from '@ocmgr/pieces-host';
import { z } from 'zod';

const mapping = sinkMappingById('bigquery');
const setup = mapping.sink.setup;
if (!setup) throw new Error('BigQuery mapping requires setup');
export const bigqueryConnector: Connector<z.infer<typeof BigQueryConnectionConfig>, null> = {
  name: 'bigquery',
  source: 'generic',
  configSchema: BigQueryConnectionConfig,
  cursorSchema: z.null(),
  setup,
  async verify(ctx) {
    const result = await invokeBigQuery(
      { connectionId: ctx.connectionId, config: ctx.config, credentials: ctx.credentials },
      mapping,
      [],
      [],
      true,
    );
    if (result.status === 'ok')
      return { ok: true, message: 'BigQuery members table verified.', details: {} };
    const bigquery = verificationGuidance.bigquery;
    let message = verificationFailure('bigquery');
    if (result.status === 'skipped') {
      if (result.code === 422) message = bigquery.schema;
      else if (result.code === 404) message = bigquery.location;
      else message = verificationFailure('bigquery', { status: result.code });
    } else if (result.credentialRefused) message = bigquery.access;
    else if (result.reason === 'BigQuery rate limit; waiting')
      message = verificationFailure('bigquery', undefined, 'limit');
    else if (result.reason === 'BigQuery service unavailable')
      message = verificationFailure('bigquery', undefined, 'unavailable');
    return { ok: false, message, details: {} };
  },
  async discover() {
    return { streams: [] };
  },
  async backfill() {
    throw new Error('BigQuery is write-only. Use sink backfill.');
  },
};
