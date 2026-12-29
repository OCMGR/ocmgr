import { gzipSync } from 'node:zlib';
import { PieceCredentialError } from '@ocmgr/core';
import { s3Destination, s3Prefix } from './s3.js';
import { snowflakeRequestId } from './snowflake.js';

export interface SinkDeliveryMetadata {
  id: string;
  sinkId: string;
  sequence: number;
  /** The durable lease this worker owns when admitting a remote warehouse job. */
  claim?: { attempt: number; until: string };
  createdAt: string;
  /** Persisted before the first provider call; absent means legacy behavior. */
  requestProtocol?: 1 | 2;
}

const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value))
    throw new Error('Sink table and column names must be plain SQL identifiers');
  return `"${value}"`;
};

/**
 * Validate before resolving credentials or claiming a delivery attempt.
 *
 * `provisionable` is `verify`'s (and `sink create`'s) answer for a Google
 * Sheets connection with no spreadsheet yet: `verify` creates one the
 * `drive.file` grant can reach, so its absence is not a fault
 * there. Everywhere else it is, and the repair is that same `verify`.
 */
export function validateWarehouseSinkConfig(
  piece: string,
  config: Record<string, unknown>,
  connectionId?: string,
  subjects?: readonly WarehouseSinkSubject[],
  options: { provisionable?: boolean } = {},
): void {
  // Stored connections can predate setup validation. The renderer alone
  // needs only the prefix, but verification and claims need the whole target.
  if (
    piece === '@activepieces/piece-amazon-s3' &&
    connectionId !== undefined &&
    !s3Destination.safeParse(config).success
  )
    throw new PieceCredentialError(
      'Check the S3 bucket name, AWS region and object prefix before sending.',
    );
  if (
    piece === '@activepieces/piece-snowflake' &&
    (typeof config.database !== 'string' || !config.database.trim())
  ) {
    const command = connectionId
      ? ` Run ocmgr connection update ${connectionId} --config '{"database":"YOUR_DATABASE"}', replacing YOUR_DATABASE with the existing database containing the sink table, then retry.`
      : ' Set database on the Snowflake connection to the existing database containing the sink table, then retry.';
    throw new PieceCredentialError(`The Snowflake connection is missing its database.${command}`);
  }
  if (
    piece === '@activepieces/piece-google-sheets' &&
    !(options.provisionable === true && (config.spreadsheet_id ?? null) === null) &&
    (typeof config.spreadsheet_id !== 'string' ||
      !/^[A-Za-z0-9_-]{20,128}$/.test(config.spreadsheet_id))
  ) {
    throw new PieceCredentialError(
      'The Google Sheets connection names no spreadsheet yet. Run `ocmgr sink verify <sink>`: it ' +
        'creates one this connection can reach and records its id on the connection' +
        (connectionId ? ` (${connectionId}).` : '.'),
    );
  }
  if (
    subjects?.includes('activity') &&
    (WAREHOUSE_TABLES[piece] || piece === '@ocmgr/adapter-bigquery')
  ) {
    const tables = WAREHOUSE_TABLES[piece] ?? {
      members: 'ocmgr_members',
      organisations: 'ocmgr_organisations',
      fold: (s: string) => s,
    };
    const names = [...new Set(subjects)].map((subject) =>
      tables.fold(String(tableFor(config, `${subject}_id`, tables.members, tables.organisations))),
    );
    if (new Set(names).size !== names.length)
      throw new SharedWarehouseTableError(
        'Members, organisations and activities require separate warehouse tables. Set table, organisations_table and activities_table, then run sink verify.',
      );
  }
  sharedTableProblem(piece, config, connectionId, subjects);
}

/**
 * The refusal {@link validateWarehouseSinkConfig} gives a connection that would
 * write members and organisations to one table. A `PieceCredentialError` (a
 * CONFIG exit, a repair to run) that a caller can tell apart from the others:
 * delivery holds an organisation row on it until the connection changes,
 * while a missing database or spreadsheet remains a credential error.
 */
export class SharedWarehouseTableError extends PieceCredentialError {
  constructor(message: string) {
    super(message);
    this.name = 'SharedWarehouseTableError';
  }
}

/** What a sink writes, as far as a warehouse table is concerned. */
export type WarehouseSinkSubject = 'member' | 'organisation' | 'activity';

/** The two shipped default tables, and how a name is compared, per warehouse. */
const WAREHOUSE_TABLES: Record<
  string,
  { members: string; organisations: string; fold: (name: string) => string }
> = {
  // Postgres folds an unquoted name to lower case, but the statement quotes
  // the name it is given, so two spellings are two tables there.
  '@ocmgr/adapter-bigquery': {
    members: 'ocmgr_members',
    organisations: 'ocmgr_organisations',
    fold: (name) => name,
  },
  '@activepieces/piece-postgres': {
    members: 'ocmgr_members',
    organisations: 'ocmgr_organisations',
    fold: (name) => name,
  },
  // The Snowflake adapter upper-cases every name before quoting it.
  '@activepieces/piece-snowflake': {
    members: 'OCMGR_MEMBERS',
    organisations: 'OCMGR_ORGANISATIONS',
    fold: (name) => name.toUpperCase(),
  },
};

/**
 * Refuse a connection that would write both subjects to one table.
 * `subjects` is what the sinks on this connection write, the one being checked
 * included; a caller that does not pass it gets no check. Organisation rows
 * sent to a members table would fail at `ON CONFLICT (organisation_id)`.
 */
function sharedTableProblem(
  piece: string,
  config: Record<string, unknown>,
  connectionId: string | undefined,
  subjects: readonly WarehouseSinkSubject[] | undefined,
): void {
  const tables = WAREHOUSE_TABLES[piece];
  if (!tables || !subjects?.includes('member') || !subjects.includes('organisation')) return;
  const members = String(tableFor(config, 'member_id', tables.members, tables.organisations));
  const organisations = String(
    tableFor(config, 'organisation_id', tables.members, tables.organisations),
  );
  if (tables.fold(members) !== tables.fold(organisations)) return;
  const repair = `{"organisations_table":"${tables.organisations}"}`;
  const command = connectionId
    ? ` Run ocmgr connection update ${connectionId} --config '${repair}', naming the table the organisation rows belong in (it needs an organisation_id key column), then retry.`
    : ` Set organisations_table on the connection to the table the organisation rows belong in (it needs an organisation_id key column), then retry.`;
  throw new SharedWarehouseTableError(
    `This connection serves a members sink and an organisation sink, and would write both to the table ${members}, where every organisation upsert fails on its organisation_id key.${command}`,
  );
}

/**
 * The table a row goes to. One connection serves both subjects (`postgres`
 * and `postgres-organisations` share `piece:postgres`), so the table follows
 * the subject, which the key column names — as the Google Sheets tab does.
 *
 * A member row goes to `table`. An organisation row goes to
 * `organisations_table` when the connection names one; otherwise to `table`
 * when that names something other than the members default, for compatibility
 * with organisation-only connections using `table`; otherwise to the
 * organisations default. "Names none" includes the members default itself: the
 * reviewed mapping declares `table: {default: ocmgr_members}`
 * (`OCMGR_MEMBERS` on Snowflake), and both `pieceConfigSchema` — which every
 * delivery's config is parsed through — and the stored connection row carry
 * it, so `config.table` is never absent in production. A connection that
 * would still send both subjects to one table is refused by
 * `validateWarehouseSinkConfig`.
 */
const tableFor = (
  config: Record<string, unknown>,
  key: string,
  members: string,
  organisations: string,
): unknown => {
  if (key.toLowerCase() === 'activity_id')
    return (
      config.activities_table ??
      (members === members.toUpperCase() ? 'OCMGR_ACTIVITIES' : 'ocmgr_activities')
    );
  const configured = config.table;
  if (key.toLowerCase() !== 'organisation_id') return configured ?? members;
  if (config.organisations_table !== undefined) return config.organisations_table;
  return configured === undefined || String(configured).toLowerCase() === members.toLowerCase()
    ? organisations
    : configured;
};

// Inspect metadata only. Even an INSERT of zero rows could fire a statement trigger.
// ON CONFLICT (id) needs a valid, unconditional unique index on that key alone.
// INCLUDE columns don't count. A matching deferrable index also prevents the
// upsert, even alongside an immediate one, so check every matching arbiter.
const POSTGRES_CHECK = `
  SELECT
    count(a.attnum) = cardinality($4::text[]) AND
      bool_and(a.attname <> 'merged' OR
        (a.atttypid = 'pg_catalog.bool'::regtype AND NOT a.attnotnull)) AS columns_ok,
    array_to_string(array_agg(a.attname::text ORDER BY a.attname)
      FILTER (WHERE a.attnotnull AND a.attname::text = ANY($5::text[])), ', ') AS not_null,
    pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND
      bool_and(pg_catalog.has_column_privilege(t.oid, a.attnum, 'INSERT')
        AND pg_catalog.has_column_privilege(t.oid, a.attnum, 'SELECT')
        AND (a.attname::text = $3 OR pg_catalog.has_column_privilege(t.oid, a.attnum, 'UPDATE'))) AS access_ok,
    (SELECT bool_and(i.indimmediate)
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_attribute k ON k.attrelid = i.indrelid AND k.attnum = i.indkey[0]
      WHERE i.indrelid = t.oid AND i.indisunique AND i.indisvalid
        AND i.indpred IS NULL AND i.indnkeyatts = 1 AND k.attname::text = $3) AS key_ok
  FROM pg_catalog.pg_class t
  JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
    AND a.attnum > 0 AND NOT a.attisdropped AND a.attname::text = ANY($4::text[])
  WHERE n.nspname::text = $1 AND t.relname::text = $2 AND t.relkind IN ('r', 'p')
  GROUP BY t.oid, n.oid`;

/** Adapters for the exact props of the reviewed warehouse actions. Values never enter SQL. */
export function warehouseSinkProps(
  piece: string,
  config: Record<string, unknown>,
  props: Record<string, unknown>,
  delivery?: SinkDeliveryMetadata,
  rows?: Record<string, unknown>[],
  deliveryIds?: string[],
): Record<string, unknown> {
  validateWarehouseSinkConfig(piece, config);
  if (piece === '@activepieces/piece-postgres') {
    const columns = props.columns as Record<string, unknown>;
    const names = Object.keys(columns);
    const key = String(props.conflict_target);
    if (!names.includes(key)) throw new Error('Sink row is missing its member key');
    const schema = config.schema ?? 'public';
    const table = tableFor(config, key, 'ocmgr_members', 'ocmgr_organisations');
    const target = `${identifier(schema)}.${identifier(table)}`;
    const columnList = names.map(identifier).join(', ');
    const batch = [...new Map((rows ?? [columns]).map((r) => [r[key], r])).values()];
    const updates = names
      .filter((n) => n !== key)
      .map((n) => `${identifier(n)} = EXCLUDED.${identifier(n)}`);
    return {
      query:
        props.ocmgr_check === true
          ? POSTGRES_CHECK
          : `INSERT INTO ${target} (${columnList}) VALUES ${batch.map((_, row) => `(${names.map((_, i) => `$${row * names.length + i + 1}`).join(', ')})`).join(', ')} ON CONFLICT (${identifier(key)}) ${updates.length ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING'}${!rows && key === 'member_id' ? ' RETURNING 1 AS datum_written' : ''}`,
      args:
        props.ocmgr_check === true
          ? [schema, table, key, names, props.nullable ?? []]
          : batch.flatMap((r) =>
              names.map((n) => (Array.isArray(r[n]) ? JSON.stringify(r[n]) : (r[n] ?? null))),
            ),
      query_timeout: 25000,
      connection_timeout_ms: 10000,
      application_name: 'ocmgr',
    };
  }
  if (piece === '@activepieces/piece-snowflake') {
    const columns = props.table_column_values as Record<string, unknown>;
    const key = String(props.match_column);
    if (!Object.hasOwn(columns, key)) throw new Error('Sink row is missing its member key');
    const quote = (name: unknown) =>
      identifier(typeof name === 'string' ? name.toUpperCase() : name);
    return {
      database: config.database,
      schema: config.schema ?? 'PUBLIC',
      ...(props.ocmgr_check === true ? { ocmgr_check: true } : {}),
      ...(delivery
        ? {
            ocmgr_request_id: deliveryIds?.length
              ? snowflakeRequestId(deliveryIds.slice().sort().join(','), rows)
              : delivery.id,
            ocmgr_request_protocol: delivery.requestProtocol ?? 1,
          }
        : {}),
      table: [
        config.database,
        config.schema ?? 'PUBLIC',
        tableFor(config, key, 'OCMGR_MEMBERS', 'OCMGR_ORGANISATIONS'),
      ]
        .map(quote)
        .join('.'),
      match_column: quote(key),
      ...(rows
        ? {
            ocmgr_rows: rows.map((r) =>
              Object.fromEntries(
                Object.entries(r).map(([k, v]) => [
                  quote(k),
                  Array.isArray(v) ? JSON.stringify(v) : v,
                ]),
              ),
            ),
          }
        : {}),
      table_column_values: Object.fromEntries(
        Object.entries(columns).map(([k, v]) => [
          quote(k),
          Array.isArray(v) ? JSON.stringify(v) : v,
        ]),
      ),
    };
  }
  if (piece === '@activepieces/piece-amazon-s3') {
    if (!delivery) throw new Error('An S3 sink write requires a durable delivery id');
    const prefix = s3Prefix(config.prefix);
    const row = {
      ...(props.line as Record<string, unknown>),
      delivery_sequence: delivery.sequence,
    };
    return {
      file: { ocmgr_base64: gzipSync(`${JSON.stringify(row)}\n`).toString('base64') },
      fileName: `${prefix}/sink=${delivery.sinkId}/dt=${delivery.createdAt.slice(0, 10)}/${delivery.id}.jsonl.gz`,
      type: 'application/gzip',
    };
  }
  return props;
}
