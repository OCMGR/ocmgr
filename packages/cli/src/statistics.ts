import { refreshStatistics } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import pg from 'pg';
import { z } from 'zod';

export const STATISTICS_REFRESH_CRON = '* * * * *';

/**
 * Refresh planner statistics after a large import. On a pool of its own because
 * ANALYZE needs the tables' owner, and the worker's pool takes the app role.
 */
export function statisticsRefreshJob(options: { connectionString: string }) {
  return defineSystemJob({
    name: 'statistics.refresh',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 1800 },
    sendOptions: () => ({ singletonKey: 'statistics.refresh' }),
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const pool = new pg.Pool({
        connectionString: options.connectionString,
        max: 1,
        connectionTimeoutMillis: 5_000,
      });
      try {
        const tables = await refreshStatistics(pool, { signal: ctx.signal });
        if (tables.length > 0) ctx.log('database statistics refreshed', { tables });
      } finally {
        await pool.end();
      }
    },
  });
}
