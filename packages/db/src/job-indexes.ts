import type { PoolClient } from 'pg';

export const JOB_INDEX_MARKER = /^-- ocmgr:pgboss-job-index\r?$/m;

// Keep the supported template/bound grammar narrow: these are SQL text lists,
// not arbitrary expressions. Refuse unfamiliar layouts instead of silently
// omitting an index a queue needs.
function textList(sql: string): string[] {
  if (!/^\s*'(?:[^'\\]|'')*'(?:\s*,\s*'(?:[^'\\]|'')*')*\s*$/.test(sql))
    throw new Error('expected a pg-boss queue-name literal list');
  return [...sql.matchAll(/'((?:[^']|'')*)'/g)].map((match) =>
    (match[1] as string).replaceAll("''", "'"),
  );
}

/** Generated online index templates for pg-boss-owned tables. Called under the
 * migration session lock, outside a transaction, both at migrate and at boot.
 * Indexes live on leaves: no blocking recursive CREATE INDEX on the parent.
 * An absent schema is normal before the first worker starts.
 */
export async function applyJobIndex(
  client: PoolClient,
  statement: string,
  schema: string,
  execute: (statement: string) => Promise<void>,
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
  const sql = statement.replace(/--[^\n]*/g, '').trim();
  const template = sql.match(
    /^CREATE INDEX CONCURRENTLY IF NOT EXISTS (\w+)\s+ON pgboss\.job\s+(\([\s\S]+);$/,
  );
  if (!template) throw new Error('expected a concurrent pg-boss job index template');
  // Maintenance needs active jobs in every queue, including pg-boss's cron
  // queue. Accept exactly that all-queue predicate, otherwise keep the named
  // conjunctive shape: an OR could require partitions not named by the list.
  const allActive = /^\(name\)\s+WHERE\s+state\s*=\s*'active'\s*$/i.test(template[2] ?? '');
  const predicate = template[2]?.match(
    /\bWHERE\s+state\s*(?:=\s*'\w+'|<\s*'active'\s+AND\s+NOT\s+blocked)\s+AND\s+name\s+IN\s*\(([\s\S]+)\)\s*$/i,
  );
  if (!allActive && !predicate?.[1])
    throw new Error('expected a state and queue-name job index predicate');
  const queues = allActive ? null : new Set(textList(predicate?.[1] as string));
  const { rows } = await client.query<{
    table_name: string;
    index_name: string;
    partition_bound: string | null;
  }>(
    `WITH RECURSIVE tables AS (
       SELECT oid, relname, relkind, relpartbound FROM pg_class WHERE oid = to_regclass($1)
       UNION ALL
       SELECT c.oid, c.relname, c.relkind, c.relpartbound FROM tables t
       JOIN pg_inherits i ON i.inhparent = t.oid JOIN pg_class c ON c.oid = i.inhrelid
     )
     SELECT relname AS table_name, $2::text || '_' || substr(md5(relname), 1, 12) AS index_name,
       pg_get_expr(relpartbound, oid) AS partition_bound
     FROM tables WHERE relkind = 'r' ORDER BY relname`,
    [`${schema}.job`, template[1]],
  );
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const row of rows) {
    // A plain job table or DEFAULT partition can hold any of the queues.
    // Dedicated pg-boss partitions are LIST (name); their hashed table names
    // cannot tell us which queue they hold, but the catalog bound can.
    if (row.partition_bound !== null && row.partition_bound !== 'DEFAULT') {
      const bound = row.partition_bound.match(/^FOR VALUES IN \(([\s\S]+)\)$/);
      if (!bound?.[1]) throw new Error('unexpected pg-boss job partition bound');
      const names = textList(bound[1]);
      if (queues && !names.some((name) => queues.has(name))) continue;
    }
    const index = `${quote(schema)}.${quote(row.index_name)}`;
    const existing = await client.query<{ indisvalid: boolean }>(
      'SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)',
      [index],
    );
    if (existing.rows[0]?.indisvalid === true) continue;
    // IF NOT EXISTS alone would preserve a failed concurrent build forever.
    // All our builders share the migration lock; never remove a live build.
    if (existing.rows[0]) await execute(`DROP INDEX CONCURRENTLY IF EXISTS ${index}`);
    await execute(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quote(row.index_name)} ON ${quote(schema)}.${quote(row.table_name)} ${template[2]}`,
    );
  }
}
