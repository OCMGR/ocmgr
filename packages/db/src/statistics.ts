/**
 * Planner statistics after a large import (ADR 0039, as amended 2027-01-02).
 *
 * Every workspace shares each table's statistics. Autovacuum refreshes them
 * once 2% of a table has changed (migration 0120), so on a large instance a
 * whole new community can arrive without reaching that share: its rows are then
 * estimated as none, and reads of it repeat whole-workspace scans. This refreshes
 * a table once a fixed number of its rows has changed, whatever its size.
 *
 * It reads the server's own count of changed rows, so it covers every way in
 * (imports, pushes, matching, profile rebuilds) without any of them asking.
 */
import type { Pool } from 'pg';

/** Changed rows that make a table's statistics worth refreshing. */
export const STATISTICS_REFRESH_ROWS = 2_000;

/**
 * ANALYZE every workspace table with at least `minimumChanges` changed rows,
 * and name them. `pool` must connect as the tables' owner.
 */
export async function refreshStatistics(
  pool: Pool,
  options: { minimumChanges?: number; signal?: AbortSignal | undefined } = {},
): Promise<string[]> {
  const client = await pool.connect();
  const refreshed: string[] = [];
  try {
    // Autovacuum's own pacing: a manual ANALYZE is otherwise unthrottled.
    await client.query(`set vacuum_cost_delay = '2ms'`);
    const { rows } = await client.query<{ name: string }>(
      `select format('%I.%I', s.schemaname, s.relname) as name
         from pg_stat_user_tables s
        where s.schemaname = 'public'
          and s.n_mod_since_analyze >= $1
          and exists (
            select from pg_attribute a
             where a.attrelid = s.relid and a.attname = 'workspace_id' and not a.attisdropped
          )
        order by s.n_mod_since_analyze desc, s.relname`,
      [options.minimumChanges ?? STATISTICS_REFRESH_ROWS],
    );
    for (const { name } of rows) {
      if (options.signal?.aborted) break;
      // Autovacuum may be analysing the same table; its result is as good.
      await client.query(`analyze (skip_locked) ${name}`);
      refreshed.push(name);
    }
    return refreshed;
  } finally {
    await client.query('reset vacuum_cost_delay').catch(() => undefined);
    client.release();
  }
}
