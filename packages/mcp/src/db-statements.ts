import { RequestRefusedError } from '@ocmgr/engine';
import { statisticsPermission } from '@ocmgr/telemetry';
import { z } from 'zod';

export const DbStatementsInput = z.strictObject({
  top: z.number().int().min(1).max(100).default(20),
  sort: z.enum(['total', 'mean', 'calls']).default('total'),
  minCalls: z.number().int().min(0).optional(),
});
export const DbStatementsOutput = z.object({
  database: z.string(),
  trackIoTiming: z.boolean(),
  statsSince: z
    .string()
    .nullable()
    .describe(
      'Cluster-wide pg_stat_statements_info.stats_reset; a database-only reset does not advance it.',
    ),
  dealloc: z.number(),
  statements: z.array(
    z.object({
      queryId: z.string(),
      query: z.string(),
      truncated: z.boolean(),
      calls: z.number(),
      totalMs: z.number(),
      meanMs: z.number(),
      maxMs: z.number(),
      stddevMs: z.number(),
      rows: z.number(),
      sharedBlksHit: z.number(),
      sharedBlksRead: z.number(),
      hitRatio: z.number().nullable(),
      sharedBlkReadMs: z.number().nullable(),
      sharedBlkWriteMs: z.number().nullable(),
      tempBlksWritten: z.number(),
      walBytes: z.number().nullable(),
    }),
  ),
});
export const ResetDbStatementsInput = z.strictObject({ confirm: z.literal(true) });
export const ResetDbStatementsOutput = z.object({
  database: z.string(),
  message: z.literal(
    'Cleared query statistics for this database only; no community data was changed.',
  ),
});
interface StatementsDb {
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}
export interface DbStatementsAccess {
  get(input: z.infer<typeof DbStatementsInput>): Promise<z.infer<typeof DbStatementsOutput>>;
  reset(): Promise<z.infer<typeof ResetDbStatementsOutput>>;
}
const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
const extensionHint =
  'As the database owner/superuser: CREATE EXTENSION IF NOT EXISTS pg_stat_statements;';
function statsDenied(role: string) {
  return new RequestRefusedError(
    'CONFIG',
    'The login cannot read other roles’ query statistics. NOINHERIT logins gain nothing from a plain grant.',
    `As an administrator: GRANT pg_read_all_stats TO ${quote(role)} WITH INHERIT TRUE;`,
  );
}
/** Fixed ordering expressions; caller values never become SQL text. */
export function statementsSql(namespace: string, sort: z.infer<typeof DbStatementsInput>['sort']) {
  const order = { total: 'total_exec_time', mean: 'mean_exec_time', calls: 'calls' }[sort];
  return `/* ocmgr_db_statements_report */
    select s.queryid::text as "queryId", left(s.query, 2000) as query,
      length(s.query) > 2000 as truncated, s.calls::float8 as calls,
      s.total_exec_time as "totalMs", s.mean_exec_time as "meanMs",
      s.max_exec_time as "maxMs", s.stddev_exec_time as "stddevMs", s.rows::float8 as rows,
      s.shared_blks_hit::float8 as "sharedBlksHit", s.shared_blks_read::float8 as "sharedBlksRead",
      s.shared_blks_hit::float8 / nullif(s.shared_blks_hit::float8 + s.shared_blks_read, 0) as "hitRatio",
      case when current_setting('track_io_timing') = 'on' then s.shared_blk_read_time else null end as "sharedBlkReadMs",
      case when current_setting('track_io_timing') = 'on' then s.shared_blk_write_time else null end as "sharedBlkWriteMs",
      s.temp_blks_written::float8 as "tempBlksWritten", (to_jsonb(s)->>'wal_bytes')::float8 as "walBytes"
    from ${quote(namespace)}.pg_stat_statements s join pg_database d on d.oid = s.dbid
    where d.datname = current_database() and s.calls >= $1
      and position('ocmgr_db_statements_report' in s.query) = 0
    order by s.${order} desc, s.queryid, s.userid, s.toplevel limit $2`;
}
/** Uses the same login pool as queueOps and the telemetry sampler; no tenant-table reads. */
export function dbStatementsAccess(db: StatementsDb): DbStatementsAccess {
  async function ready() {
    const { rows } = await db.query<{ namespace: string }>(
      `select n.nspname as namespace from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements'`,
    );
    if (!rows[0])
      throw new RequestRefusedError(
        'CONFIG',
        'pg_stat_statements is not installed in this database.',
        extensionHint,
      );
    return rows[0].namespace;
  }
  async function mapError<T>(fn: () => Promise<T>, read = false): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RequestRefusedError) throw error;
      const code = (error as { code?: string }).code;
      if (read && code === '42501') throw statsDenied((await statisticsPermission(db)).role);
      if (code === '55000')
        throw new RequestRefusedError(
          'CONFIG',
          'pg_stat_statements must be loaded via shared_preload_libraries.',
          'Configure shared_preload_libraries and restart Postgres; see https://ocmgr.com/docs/self-hosting/telemetry.',
        );
      if (code === '42P01' || code === '42883')
        throw new RequestRefusedError(
          'CONFIG',
          'pg_stat_statements is missing or needs an extension upgrade in this database.',
          extensionHint,
        );
      throw error;
    }
  }
  return {
    get: (raw) =>
      mapError(async () => {
        const input = DbStatementsInput.parse(raw);
        const namespace = await ready();
        const permission = await statisticsPermission(db);
        if (!permission.readable) throw statsDenied(permission.role);
        const { rows: metadata } = await db.query<{
          database: string;
          trackIoTiming: boolean;
          statsSince: Date | string | null;
          dealloc: number;
        }>(
          `select current_database() as database, current_setting('track_io_timing') = 'on' as "trackIoTiming",
        stats_reset as "statsSince", dealloc::float8 as dealloc from ${quote(namespace)}.pg_stat_statements_info`,
        );
        // Check before ranking: a hidden row must not disappear below the requested top/minCalls.
        const hidden = await db.query<{ hidden: boolean }>(`select exists (
        select 1 from ${quote(namespace)}.pg_stat_statements s join pg_database d on d.oid = s.dbid
        where d.datname = current_database() and (s.query = '<insufficient privilege>' or s.query is null)
      ) as hidden`);
        if (hidden.rows[0]?.hidden) throw statsDenied(permission.role);
        let statements: z.infer<typeof DbStatementsOutput>['statements'];
        try {
          ({ rows: statements } = await db.query<
            z.infer<typeof DbStatementsOutput>['statements'][number]
          >(statementsSql(namespace, input.sort), [input.minCalls ?? 1, input.top]));
        } catch (error) {
          if ((error as { code?: string }).code === '42501') throw statsDenied(permission.role);
          throw error;
        }
        if (statements.some((s) => s.query === '<insufficient privilege>' || s.query === null))
          throw statsDenied(permission.role);
        const meta = metadata[0];
        if (!meta)
          throw new RequestRefusedError(
            'CONFIG',
            'pg_stat_statements_info returned no statistics metadata.',
          );
        return {
          ...meta,
          statsSince:
            meta.statsSince instanceof Date ? meta.statsSince.toISOString() : meta.statsSince,
          statements,
        };
      }, true),
    reset: () =>
      mapError(async () => {
        const namespace = await ready();
        // PG17 extension 1.11 has a fourth minmax_only boolean (default false).
        // Older installed extension versions expose the three-argument signature.
        const { rows } = await db.query<{
          role: string;
          database: string;
          signature: string;
          allowed: boolean;
        }>(
          `select current_user as role, current_database() as database,
          p.oid::regprocedure::text as signature, has_function_privilege(current_user, p.oid, 'EXECUTE') as allowed
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = $1 and p.proname = 'pg_stat_statements_reset'
          and p.proargtypes::text in ('26 26 20', '26 26 20 16') order by p.pronargs desc limit 1`,
          [namespace],
        );
        const fn = rows[0];
        if (!fn)
          throw new RequestRefusedError(
            'CONFIG',
            'No database-scoped pg_stat_statements_reset signature is installed.',
            'Update the pg_stat_statements extension; a cluster-wide reset is never used.',
          );
        const denied = () =>
          new RequestRefusedError(
            'CONFIG',
            'The login lacks EXECUTE on pg_stat_statements_reset.',
            `As the function owner/superuser: GRANT EXECUTE ON FUNCTION ${fn.signature} TO ${quote(fn.role)};`,
          );
        if (!fn.allowed) throw denied();
        try {
          await db.query(
            `select ${quote(namespace)}.pg_stat_statements_reset(0::oid, (select oid from pg_database where datname = current_database()), 0::bigint)`,
          );
        } catch (error) {
          if ((error as { code?: string }).code === '42501') throw denied();
          throw error;
        }
        return {
          database: fn.database,
          message:
            'Cleared query statistics for this database only; no community data was changed.',
        };
      }),
  };
}
