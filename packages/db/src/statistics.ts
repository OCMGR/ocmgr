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
 * It cannot recover counters lost in a server crash.
 */
import { DatabaseError, type Pool } from 'pg';

/** Changed rows that make a table's statistics worth refreshing. */
export const STATISTICS_REFRESH_ROWS = 2_000;

/**
 * ANALYZE every workspace table with at least `minimumChanges` changed rows,
 * and name them. `pool` must connect as the tables' owner.
 */
export async function refreshStatistics(
  pool: Pool,
  options: {
    minimumChanges?: number;
    signal?: AbortSignal | undefined;
    onFailure?: (tables: string[]) => void;
  } = {},
): Promise<string[]> {
  const minimum = options.minimumChanges ?? STATISTICS_REFRESH_ROWS;
  const client = await pool.connect();
  const refreshed: string[] = [];
  const failures: string[] = [];

  async function counters(id: number) {
    const { rows } = await client.query<{ analyze_count: string; changes: string }>(
      `select analyze_count, n_tup_ins + n_tup_upd + n_tup_del as changes
         from pg_stat_user_tables where relid = $1`,
      [id],
    );
    if (!rows[0]) throw new Error('table disappeared');
    return rows[0];
  }

  async function analyze(name: string) {
    try {
      // Five minutes allows a large sample at autovacuum's pace within the 30-minute job.
      await client.query(`begin;
        set local vacuum_cost_delay = '2ms';
        select set_config('statement_timeout', least(nullif(setting::int, 0), 300000)::text, true)
          from pg_settings where name = 'statement_timeout'`);
      await client.query(`analyze (skip_locked) ${name}`);
      // Flush at idle and read the counters outside this transaction's cached snapshot.
      await client.query('select pg_stat_force_next_flush(); commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    }
  }

  try {
    const { rows } = await client.query<{ id: number; name: string; permitted: boolean }>(
      `select s.relid as id, format('%I.%I', s.schemaname, s.relname) as name,
              pg_has_role('pg_database_owner', 'USAGE') or
                case when current_setting('server_version_num')::int >= 170000
                     then has_table_privilege(s.relid, 'MAINTAIN')
                     else pg_has_role(c.relowner, 'USAGE') end as permitted
         from pg_stat_user_tables s join pg_class c on c.oid = s.relid
        where s.schemaname = 'public'
          and s.n_mod_since_analyze >= $1
          and exists (
            select from pg_attribute a
             where a.attrelid = s.relid and a.attname = 'workspace_id' and not a.attisdropped
          )
        order by s.n_mod_since_analyze desc, s.relname`,
      [minimum],
    );
    for (const { id, name, permitted } of rows) {
      if (options.signal?.aborted) break;
      // Missing permission and a busy table both only warn. Only the latter can wait.
      if (!permitted) {
        failures.push(`${name} (permission denied)`);
        continue;
      }
      try {
        const before = await counters(id);
        await analyze(name);
        const after = await counters(id);
        if (after.analyze_count === before.analyze_count) continue;
        // ANALYZE clears even changes committed after its sample. Catch up once.
        if (!options.signal?.aborted && BigInt(after.changes) - BigInt(before.changes) >= minimum)
          await analyze(name);
        refreshed.push(name);
      } catch (error) {
        failures.push(error instanceof DatabaseError ? `${name} (${error.code})` : name);
      }
    }
    if (failures.length) {
      // The worker strips error messages from job receipts. Log only names and safe reasons.
      options.onFailure?.(failures);
      throw new Error(`ANALYZE failed for ${failures.join(', ')}`);
    }
    return refreshed;
  } finally {
    client.release(client.getTransactionStatus() !== 'I');
  }
}
