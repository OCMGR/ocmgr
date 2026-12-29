/** Reviewed Snowflake SQL API transport. The bundled SDK is never invoked here. */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PieceCredentialError } from '@ocmgr/core';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import type { PieceInvocation, PieceOutcome, SnowflakeDiagnostic } from '@ocmgr/pieces-runner';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { z } from 'zod';
import type { PieceCancelled } from './invoke.js';
import { readRetryAfterSeconds } from './retry-after.js';

export const isSnowflakeSqlApi = (name: string, version: string): boolean =>
  name === '@activepieces/piece-snowflake' && version === '0.3.5';

const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_$]*$/);
const authSchema = z.object({
  // No user-supplied URL, port, path, suffix or arbitrary origin.
  account: z
    .string()
    .max(255)
    .regex(/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/),
  programmaticAccessToken: z.string().min(1).max(16384),
  database: name,
  warehouse: name,
  role: name,
});
const quoted = z.string().regex(/^"[A-Z_][A-Z0-9_$]*"$/);
const rowSchema = z.object({
  table: z.string().regex(/^"[A-Z_][A-Z0-9_$]*"\."[A-Z_][A-Z0-9_$]*"\."[A-Z_][A-Z0-9_$]*"$/),
  match_column: quoted,
  table_column_values: z.record(
    quoted,
    z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
  ),
  ocmgr_rows: z
    .array(z.record(quoted, z.union([z.string(), z.number().finite(), z.boolean(), z.null()])))
    .min(1)
    .max(500)
    .optional(),
  ocmgr_check: z.boolean().optional(),
  ocmgr_request_id: z.uuid().optional(),
  ocmgr_request_protocol: z.union([z.literal(1), z.literal(2)]).optional(),
});

/** Which columns of a checked table refuse null, as its empty result describes them. */
function notNullColumns(result: { resultSetMetaData?: unknown }): string[] {
  const described = z
    .object({ rowType: z.array(z.object({ name: z.string(), nullable: z.boolean().optional() })) })
    .safeParse(result.resultSetMetaData);
  return described.success
    ? described.data.rowType.filter((c) => c.nullable === false).map((c) => c.name)
    : [];
}

/** Identifiers have already been quoted, but are validated again at the HTTP boundary. */
export function snowflakeStatement(props: Record<string, unknown>) {
  const row = rowSchema.parse(props);
  const entries = Object.entries(row.table_column_values);
  if (
    !entries.length ||
    entries.length > 100 ||
    !Object.hasOwn(row.table_column_values, row.match_column)
  )
    throw new Error('Invalid Snowflake sink columns');
  const columns = entries.map(([key]) => key);
  if (row.ocmgr_check)
    return {
      statement: `SELECT ${columns.join(', ')} FROM ${row.table} WHERE 1 = 0`,
      bindings: {},
    };
  const rows = [
    ...new Map(
      (row.ocmgr_rows ?? [row.table_column_values]).map((r) => [r[row.match_column], r]),
    ).values(),
  ];
  const bindings = Object.fromEntries(
    rows
      .flatMap((r) => columns.map((key) => r[key] ?? null))
      .map((value, i) => [
        String(i + 1),
        {
          type:
            typeof value === 'boolean'
              ? 'BOOLEAN'
              : typeof value === 'number'
                ? Number.isInteger(value)
                  ? 'FIXED'
                  : 'REAL'
                : 'TEXT',
          value: value === null ? null : String(value),
        },
      ]),
  );
  const updates = columns
    .filter((key) => key !== row.match_column)
    .map((key) => `t.${key} = s.${key}`);
  return {
    statement: `MERGE INTO ${row.table} t USING (${rows.map(() => `SELECT ${columns.map((key) => `? AS ${key}`).join(', ')}`).join(' UNION ALL ')}) s ON t.${row.match_column} = s.${row.match_column} ${updates.length ? `WHEN MATCHED THEN UPDATE SET ${updates.join(', ')} ` : ''}WHEN NOT MATCHED THEN INSERT (${columns.join(', ')}) VALUES (${columns.map((key) => `s.${key}`).join(', ')})`,
    bindings,
  };
}

/** Identical retries deduplicate; a refreshed/redacted projection is a new request. */
export function snowflakeRequestId(deliveryId: string, query: unknown): string {
  const bytes = createHash('sha256')
    .update(deliveryId)
    .update('\0')
    .update(JSON.stringify(query))
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** No SQL text, bindings, token, or provider prose escapes in an outcome. */
export async function invokeSnowflakeSqlApi(
  invocation: PieceInvocation,
  timeoutMs: number,
  fetcher: typeof fetch = policyFetch,
  cancel?: AbortSignal,
): Promise<PieceOutcome | PieceCancelled> {
  const parsed = authSchema.safeParse((invocation.auth as { props?: unknown } | undefined)?.props);
  if (!parsed.success)
    throw new PieceCredentialError(
      'Snowflake requires an account identifier, database, warehouse, role and a vaulted programmaticAccessToken. Replace legacy username/password credentials with a role-restricted Snowflake programmatic access token; passwords are not sent to the SQL API.',
    );
  const auth = parsed.data;
  if (
    invocation.kind !== 'verify' &&
    (invocation.kind !== 'action' || invocation.name !== 'upsert_row')
  )
    return { ok: false, error: 'invalid' };
  let diagnostic: SnowflakeDiagnostic = { stage: 'prepare' };
  const failed = (failure: Extract<PieceOutcome, { ok: false }>): PieceOutcome => ({
    ...failure,
    snowflake: { ...diagnostic, failure: failure.error },
  });
  const observe = (value: unknown) => {
    const body =
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    const code = z
      .string()
      .regex(/^\d{1,6}$/)
      .safeParse(body.code);
    const state = z
      .string()
      .regex(/^[A-Z0-9]{5}$/)
      .safeParse(body.sqlState);
    diagnostic = {
      stage: 'decode',
      operation: diagnostic.operation,
      httpStatus: diagnostic.httpStatus,
      ...(code.success ? { providerCode: code.data } : {}),
      ...(state.success ? { sqlState: state.data } : {}),
      handlePresent: Object.hasOwn(body, 'statementHandle'),
      handleValid: z.guid().safeParse(body.statementHandle).success,
    };
    return value;
  };
  const budget = Math.min(30_000, timeoutMs);
  if (!Number.isFinite(budget) || budget <= 0) return failed({ ok: false, error: 'timeout' });
  const deadline = AbortSignal.timeout(budget);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const origin = `https://${auth.account.toLowerCase()}.snowflakecomputing.com`;
  try {
    const query =
      invocation.kind === 'verify'
        ? {
            statement: 'SELECT CURRENT_ROLE(), CURRENT_DATABASE(), CURRENT_WAREHOUSE()',
            bindings: {},
          }
        : snowflakeStatement(invocation.propsValue);
    const deliveryId = z.uuid().parse(invocation.propsValue.ocmgr_request_id ?? randomUUID());
    const requestProtocol = z
      .union([z.literal(1), z.literal(2)])
      .parse(invocation.propsValue.ocmgr_request_protocol ?? 1);
    let requestId = snowflakeRequestId(deliveryId, query);
    const headers = {
      Authorization: `Bearer ${auth.programmaticAccessToken}`,
      'X-Snowflake-Authorization-Token-Type': 'PROGRAMMATIC_ACCESS_TOKEN',
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'OCMGR',
    };
    const body = JSON.stringify({
      ...query,
      database: auth.database.toUpperCase(),
      warehouse: auth.warehouse.toUpperCase(),
      role: auth.role.toUpperCase(),
      timeout: Math.max(1, Math.floor(budget / 1000)),
    });
    if (Buffer.byteLength(body) > 1024 * 1024) return failed({ ok: false, error: 'too_large' });
    // Delivery identity plus projection survives identical retries. retry=true works
    // on the first request and resolves an ambiguous previous submission.
    const submit = () => {
      diagnostic = { stage: 'submit', operation: 'submit' };
      return fetcher(`${origin}/api/v2/statements?requestId=${requestId}&retry=true&async=true`, {
        method: 'POST',
        headers,
        body,
        signal,
        redirect: 'error',
      });
    };
    let response = await submit();
    const cancelledHandles = new Set<string>();
    for (let attempt = 0; attempt < 30; attempt++) {
      diagnostic = {
        stage: 'response',
        operation: diagnostic.operation,
        httpStatus: response.status,
      };
      if (response.status === 429) {
        void response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          error: 'rate_limit',
          snowflake: { ...diagnostic, failure: 'rate_limit' },
          retryAfterSeconds: readRetryAfterSeconds(response.headers),
        };
      }
      if (response.status === 408 || response.status === 422) {
        // SQL API execution failures also use 422. A cancelled/expired query
        // is retryable (including erasures), unlike an invalid column or value.
        // Only reviewed identifiers affect classification; provider prose stays local.
        const failure = z
          .object({
            code: z
              .string()
              .regex(/^\d{6}$/)
              .optional(),
            sqlState: z
              .string()
              .regex(/^[A-Z0-9]{5}$/)
              .optional(),
            // Never use an unvalidated handle as a URL or an identity input.
            // Protocol 2 can recover using stronger cancellation evidence.
            statementHandle: z.unknown().optional(),
          })
          .safeParse(
            observe(
              await readJsonBounded(response, { maxBytes: 64 * 1024, timeoutMs: budget, signal }),
            ),
          );
        const cancelled =
          failure.success &&
          (failure.data.sqlState === '57014' ||
            failure.data.code === '000604' ||
            failure.data.code === '000630');
        const parsedHandle = cancelled
          ? z.guid().safeParse(failure.data.statementHandle)
          : undefined;
        const confirmedWithoutHandle =
          failure.success &&
          failure.data.sqlState === '57014' &&
          (failure.data.code === '000604' || failure.data.code === '000630');
        if (parsedHandle?.success || (requestProtocol === 2 && confirmedWithoutHandle)) {
          const handle = parsedHandle?.success ? parsedHandle.data.toLowerCase() : undefined;
          // A terminal cancellation did not commit this single statement. A
          // repeated request can keep returning that cancelled result. Advance
          // only with explicit cancellation evidence. Protocol 2 is pinned in
          // the durable delivery before any provider call: its successor never
          // depends on a handle that retry responses can omit or corrupt.
          // Legacy deliveries retain their exact old handle-derived identity.
          // Reconstructing this deterministic chain after a lost response finds
          // the same successor request, rather than executing it twice. Never
          // advance on a transport timeout, 5xx, or an unconfirmed 408.
          if (attempt === 29 || (handle !== undefined && cancelledHandles.has(handle)))
            return failed({ ok: false, error: 'timeout' });
          if (handle !== undefined) cancelledHandles.add(handle);
          requestId = snowflakeRequestId(
            requestId,
            requestProtocol === 2 ? { cancelledRequest: true } : { cancelledStatement: handle },
          );
          response = await submit();
          continue;
        }
        if (cancelled || response.status === 408) {
          if (cancelled && requestProtocol === 1)
            diagnostic.recoveryBlocked = 'legacy_request_identity';
          return failed({ ok: false, error: 'timeout' });
        }
        return failed({ ok: false, error: 'http', httpStatus: 422 });
      }
      if (response.status >= 400 && response.status <= 599) {
        void response.body?.cancel().catch(() => undefined);
        return failed({ ok: false, error: 'http', httpStatus: response.status });
      }
      if (![200, 202].includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        return failed({ ok: false, error: 'failed' });
      }
      const result = z
        .object({
          code: z.string(),
          statementHandle: z.guid().optional(),
          resultSetMetaData: z.unknown().optional(),
          data: z.unknown().optional(),
        })
        .parse(
          observe(
            await readJsonBounded(response, { maxBytes: 1024 * 1024, timeoutMs: budget, signal }),
          ),
        );
      // Require the two named MERGE counters, regardless of their order.
      const counts = z
        .object({ rowType: z.array(z.object({ name: z.string() })).length(2) })
        .safeParse(result.resultSetMetaData);
      const values = z
        .array(z.tuple([z.string(), z.string()]))
        .length(1)
        .safeParse(result.data);
      const oneWrite =
        counts.success &&
        values.success &&
        counts.data.rowType
          .map((c) => c.name.toLowerCase())
          .sort()
          .join(',') === 'number of rows inserted,number of rows updated' &&
        values.data[0]?.slice().sort().join(',') === '0,1';
      if (response.status === 200)
        return result.code === '090001'
          ? {
              ok: true,
              result: {
                valid: true,
                status: 200,
                body: {
                  success: true,
                  ...(oneWrite ? { singleRow: true } : {}),
                  ...(invocation.propsValue.ocmgr_check === true
                    ? { targetColumns: 'present', notNull: notNullColumns(result) }
                    : {}),
                },
              },
              store: invocation.store,
            }
          : failed({ ok: false, error: 'failed' });
      if (result.code !== '333334' || !result.statementHandle)
        return failed({ ok: false, error: 'failed' });
      if (attempt === 29) return failed({ ok: false, error: 'timeout' });
      diagnostic.stage = 'poll_wait';
      if (tracingEnabled())
        await withSpan(
          'pacing.wait',
          'INTERNAL',
          {
            'pacing.reason': 'snowflake.poll',
            'pacing.planned_ms': 1000,
          },
          () => delay(1000, undefined, { signal: signal }),
        );
      else await delay(1000, undefined, { signal });
      // Never follow statementStatusUrl, partition URLs, or redirects supplied
      // by the vendor. Snowflake handles are GUID-shaped, not RFC UUIDs; only
      // that fixed hexadecimal format reaches the original account's fixed path.
      diagnostic = { stage: 'poll', operation: 'poll' };
      response = await fetcher(`${origin}/api/v2/statements/${result.statementHandle}`, {
        method: 'GET',
        headers,
        signal,
        redirect: 'error',
      });
    }
    void response.body?.cancel().catch(() => undefined);
    return failed({ ok: false, error: 'timeout' });
  } catch {
    // The request ID is the delivery's, so the retry joins this statement rather
    // than repeating it.
    if (cancel?.aborted)
      return {
        ok: false,
        error: 'cancelled',
        ...(diagnostic.stage !== 'prepare' ? { dispatched: true as const } : {}),
      };
    return failed({ ok: false, error: signal.aborted ? 'timeout' : 'failed' });
  }
}
