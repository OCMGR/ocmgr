import type { ConnectorRequestCounter } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';

const counters = schema.connectionRequestCounters;

/**
 * One short transaction per add, never the caller's: the call it pays for is real
 * whether or not the delivery or page that made it goes on to commit.
 */
export function connectionRequestCounter(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
): ConnectorRequestCounter {
  return {
    async read() {
      const [row] = await db.tenant(workspaceId, (tx) =>
        tx
          .select({ period: counters.period, attempts: counters.attempts })
          .from(counters)
          .where(eq(counters.connectionId, connectionId)),
      );
      return row;
    },
    async add(period, floor, count) {
      const [row] = await db.tenant(workspaceId, (tx) =>
        tx
          .insert(counters)
          .values({ connectionId, period, attempts: floor + count })
          .onConflictDoUpdate({
            target: [counters.workspaceId, counters.connectionId],
            // Periods are `YYYY-MM`, so they sort. A clock behind the row's leaves it alone.
            set: {
              period: sql`greatest(${counters.period}, excluded.period)`,
              attempts: sql`case
                when excluded.period > ${counters.period} then excluded.attempts
                when excluded.period = ${counters.period}
                  then greatest(${counters.attempts}, ${floor}::int) + ${count}::int
                else ${counters.attempts} end`,
            },
          })
          .returning({ attempts: counters.attempts }),
      );
      if (!row) throw new Error('The request counter returned no row');
      return row.attempts;
    },
  };
}
