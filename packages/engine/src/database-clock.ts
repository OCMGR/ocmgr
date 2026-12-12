import type { Tx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** The clock used by relative-time SQL filters and pg-boss scheduling. */
export async function databaseNow(tx: Tx): Promise<Date> {
  const [row] = (await tx.execute<{ now: Date | string }>(sql`select now() as now`)).rows;
  if (!row) throw new Error('Database clock returned no row');
  return new Date(row.now);
}
