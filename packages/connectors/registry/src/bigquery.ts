import type { Connector } from '@ocmgr/core';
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
    return {
      ok: result.status === 'ok',
      message: result.status === 'ok' ? 'BigQuery members table verified.' : result.reason,
      details: {},
    };
  },
  async discover() {
    return { streams: [] };
  },
  async backfill() {
    throw new Error('BigQuery is write-only. Use sink backfill.');
  },
};
