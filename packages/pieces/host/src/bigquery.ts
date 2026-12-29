/** Reviewed Google REST transport. No SDK or service-account key reaches a piece. */
import { createHash, createSign, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SinkMapping } from '@ocmgr/connector-catalogue';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { z } from 'zod';
import { readRetryAfterSeconds } from './retry-after.js';
import type { SinkOutcome } from './sinks.js';
import { snowflakeRequestId } from './snowflake.js';

const project = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/);
const identifier = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_]+$/);
export const BigQueryConnectionConfig = z.strictObject({
  projectId: project,
  dataset: identifier,
  location: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9-]+$/)
    .default('US'),
  table: identifier.default('ocmgr_members'),
  organisations_table: identifier.default('ocmgr_organisations'),
  activities_table: identifier.default('ocmgr_activities'),
});
const account = z.object({
  type: z.literal('service_account'),
  client_email: z.email(),
  private_key: z.string().min(1),
});
const IAM =
  'Grant roles/bigquery.dataEditor on the dataset and roles/bigquery.jobUser on the project; check the table schema and location, then run sink verify.';
type Config = z.infer<typeof BigQueryConnectionConfig>;
type Field = { name: string; type: 'STRING' | 'TIMESTAMP' | 'INT64' | 'BOOL'; mode: 'NULLABLE' };
export function bigqueryTable(config: Config, mapping: SinkMapping): string {
  return mapping.subject === 'activity'
    ? config.activities_table
    : mapping.subject === 'organisation'
      ? config.organisations_table
      : config.table;
}
export function bigquerySchema(mapping: SinkMapping, markMerges = false): Field[] {
  return [
    ...new Set([
      ...mapping.fields.map((f) => f.to),
      'version',
      mapping.subject === 'organisation' ? 'dissolved' : 'redacted',
      ...(mapping.subject === 'member' && markMerges ? ['merged'] : []),
    ]),
  ].map((name) => ({
    name: identifier.parse(name),
    type: ['redacted', 'merged', 'dissolved', 'email_verified'].includes(name)
      ? 'BOOL'
      : ['occurred_at', 'first_seen', 'last_seen'].includes(name)
        ? 'TIMESTAMP'
        : ['members', 'employees', 'activity_90d'].includes(name)
          ? 'INT64'
          : 'STRING',
    mode: 'NULLABLE',
  }));
}
/** ARRAY<STRUCT> values never contain null. Each nullable field has a boolean
 * companion; the source projection creates a typed SQL NULL. Arrays are JSON text.
 * Only the columns the rows carry are named: one that is withheld keeps what it
 * holds, as in the other warehouses. The batcher groups rows by their columns. */
export function bigqueryMerge(
  config: Config,
  mapping: SinkMapping,
  input: Record<string, unknown>[],
) {
  config = BigQueryConnectionConfig.parse(config);
  const sent = (row: Record<string, unknown>) => Object.keys(row).sort().join();
  if (input.some((row) => sent(row) !== sent(input[0] ?? {})))
    throw new Error('BigQuery batch rows must have the same columns');
  const fields = bigquerySchema(mapping, true).filter((field) =>
    Object.hasOwn(input[0] ?? {}, field.name),
  );
  const key = identifier.parse(mapping.sink.key_property);
  const rows = [
    ...new Map(
      input.map((row) => {
        if (typeof row[key] !== 'string' || !row[key])
          throw new Error('BigQuery row requires its key');
        return [row[key], row];
      }),
    ).values(),
  ].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
  if (!rows.length || rows.length > 500) throw new Error('BigQuery batch must contain 1–500 rows');
  const quote = (name: string) => `\`${identifier.parse(name)}\``;
  const target = `\`${project.parse(config.projectId)}.${identifier.parse(config.dataset)}.${identifier.parse(bigqueryTable(config, mapping))}\``;
  const columns = fields.map((f) => quote(f.name));
  const query = `MERGE ${target} t USING (SELECT ${fields.map((f) => `IF(r.${quote(`${f.name}_is_null`)}, CAST(NULL AS ${f.type}), r.${quote(f.name)}) AS ${quote(f.name)}`).join(', ')} FROM UNNEST(@rows) r) s ON t.${quote(key)} = s.${quote(key)} WHEN MATCHED THEN UPDATE SET ${columns
    .filter((c) => c !== quote(key))
    .map((c) => `${c} = s.${c}`)
    .join(
      ', ',
    )} WHEN NOT MATCHED THEN INSERT (${columns.join(', ')}) VALUES (${columns.map((c) => `s.${c}`).join(', ')})`;
  return {
    query,
    useLegacySql: false,
    parameterMode: 'NAMED',
    queryParameters: [
      {
        name: 'rows',
        parameterType: {
          type: 'ARRAY',
          arrayType: {
            type: 'STRUCT',
            structTypes: fields.flatMap((f) => [
              { name: f.name, type: { type: f.type } },
              { name: `${f.name}_is_null`, type: { type: 'BOOL' } },
            ]),
          },
        },
        parameterValue: {
          arrayValues: rows.map((row) => ({
            structValues: Object.fromEntries(
              fields.flatMap((f) => {
                const value = row[f.name];
                return [
                  [`${f.name}_is_null`, { value: String(value == null) }],
                  [
                    f.name,
                    {
                      value:
                        value == null
                          ? f.type === 'BOOL'
                            ? 'false'
                            : f.type === 'INT64'
                              ? '0'
                              : f.type === 'TIMESTAMP'
                                ? '1970-01-01T00:00:00Z'
                                : ''
                          : typeof value === 'object'
                            ? JSON.stringify(value)
                            : String(value),
                    },
                  ],
                ];
              }),
            ),
          })),
        },
      },
    ],
  };
}
export interface BigQueryPendingJob {
  id: string;
  fingerprint: string;
  principal: string;
  connectionId: string;
  location: string;
}
export interface BigQueryFence {
  previous: BigQueryPendingJob | undefined;
  legacy: string[];
  credentialsFor(connectionId: string): Promise<Record<string, string>>;
  checkedLegacy(connectionId: string): Promise<void>;
  reserve(job: BigQueryPendingJob): Promise<void>;
  settle(): Promise<void>;
}
export interface BigQueryContext {
  verifyMergeMarker?: boolean | undefined;
  fence?: BigQueryFence | undefined;
  connectionId: string;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  fetch?: typeof fetch | undefined;
  now?: () => number;
  signal?: AbortSignal | undefined;
}
const tokens = new Map<string, { token: string; expires: number }>();
const pendingTokens = new Map<string, Promise<string>>();
class Refusal extends Error {
  constructor(
    readonly outcome: SinkOutcome,
    readonly ambiguous = false,
  ) {
    super('BigQuery request refused');
  }
}
const retry = (reason: string, seconds = 60): Extract<SinkOutcome, { status: 'retry' }> => ({
  status: 'retry',
  reason,
  seconds,
  paced: true,
});
const credentialRefusal = (): SinkOutcome => ({
  status: 'retry',
  seconds: 60,
  paced: true,
  credentialRefused: true,
  reason: `BigQuery credentials refused. ${IAM}`,
});
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
async function json(
  ctx: BigQueryContext,
  url: string,
  init: RequestInit,
  tokenEndpoint = false,
  jobResource = false,
): Promise<Record<string, unknown>> {
  const response = await (ctx.fetch ?? policyFetch)(url, {
    ...init,
    redirect: 'error',
    signal: ctx.signal ?? null,
  });
  if ((tokenEndpoint && [400, 401].includes(response.status)) || response.status === 401) {
    void response.body?.cancel().catch(() => undefined);
    throw new Refusal(credentialRefusal());
  }
  const rateLimit = () =>
    new Refusal(
      retry('BigQuery rate limit; waiting', readRetryAfterSeconds(response.headers, ctx.now?.())),
    );
  if (response.status === 429) {
    void response.body?.cancel().catch(() => undefined);
    throw rateLimit();
  }
  const body = record(
    await readJsonBounded(response, {
      maxBytes: 1024 * 1024,
      timeoutMs: 30000,
      signal: ctx.signal,
    }),
  );
  if (jobResource && response.ok) return body;
  const error = record(body.error);
  const reasons = [
    ...(Array.isArray(error.errors) ? error.errors : []),
    ...(Array.isArray(body.errors) ? body.errors : []),
    error,
    record(record(body.status).errorResult),
  ];
  if (
    reasons.some(
      (r) =>
        ['rateLimitExceeded', 'jobRateLimitExceeded', 'quotaExceeded'].includes(
          String(record(r).reason),
        ) || /too many DML statements outstanding/i.test(String(record(r).message ?? '')),
    )
  )
    throw rateLimit();
  if (response.status === 404)
    throw new Refusal({
      status: 'skipped',
      code: 404,
      reason: `BigQuery table or dataset not found. ${IAM}`,
    });
  if (response.status >= 500) throw new Refusal(retry('BigQuery service unavailable'), true);
  if (!response.ok || record(body.status).errorResult)
    throw new Refusal({
      status: 'skipped',
      code: response.ok ? 422 : response.status,
      repairable: true,
      reason: `BigQuery refused the operation. ${IAM}`,
    });
  return body;
}
async function accessToken(ctx: BigQueryContext): Promise<string> {
  let sa: z.infer<typeof account>;
  try {
    sa = account.parse(JSON.parse(ctx.credentials.serviceAccountJson ?? ''));
  } catch {
    throw new Refusal(credentialRefusal());
  }
  const cacheKey = createHash('sha256')
    .update(ctx.connectionId)
    .update('\0')
    .update(sa.client_email)
    .update('\0')
    .update(sa.private_key)
    .digest('hex');
  const now = ctx.now?.() ?? Date.now();
  const cached = tokens.get(cacheKey);
  if (cached && cached.expires > now + 60000) return cached.token;
  const pending = pendingTokens.get(cacheKey);
  if (pending) return pending;
  const exchange = async () => {
    const iat = Math.floor(now / 1000);
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/bigquery', aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 })}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
    } catch {
      throw new Refusal(credentialRefusal());
    }
    const body = await json(
      ctx,
      'https://oauth2.googleapis.com/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: `${unsigned}.${signature}`,
        }).toString(),
      },
      true,
    );
    if (
      typeof body.access_token !== 'string' ||
      body.token_type !== 'Bearer' ||
      !Number.isFinite(Number(body.expires_in))
    )
      throw new Refusal(credentialRefusal());
    // Bounded process-local cache; keys and tokens never enter durable state.
    if (tokens.size >= 1000) tokens.clear();
    tokens.set(cacheKey, {
      token: body.access_token,
      expires: now + Math.min(3600, Number(body.expires_in)) * 1000,
    });
    return body.access_token;
  };
  const promise = exchange();
  pendingTokens.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    pendingTokens.delete(cacheKey);
  }
}
const JOB_FIELDS =
  'status(state,errorResult/reason),statistics/query/dmlStats,configuration/labels';
const pendingJob = () => retry('BigQuery table is waiting for a previous job to finish', 10);

async function runFencedQuery(
  ctx: BigQueryContext,
  fence: BigQueryFence,
  config: Config,
  mapping: SinkMapping,
  query: ReturnType<typeof bigqueryMerge>,
  fingerprint: string,
  headers: Record<string, string>,
  root: string,
): Promise<SinkOutcome> {
  const jobs = `${root}/jobs`;
  const table = `${config.projectId}.${config.dataset}.${bigqueryTable(config, mapping)}`;
  async function ownerHeaders(connectionId: string) {
    if (connectionId === ctx.connectionId) return headers;
    const token = await accessToken({
      ...ctx,
      connectionId,
      credentials: await fence.credentialsFor(connectionId),
    });
    return { ...headers, Authorization: `Bearer ${token}` };
  }
  // Tables with legacy writes may have active jobs without a stored job ID.
  // Scan the service account's own active jobs once per connection for these.
  const jobList = z.object({
    kind: z.literal('bigquery#jobList'),
    jobs: z
      .array(
        z.object({
          configuration: z.object({
            jobType: z.string().optional(),
            query: z.object({ query: z.string().min(1) }).optional(),
          }),
        }),
      )
      .optional(),
    nextPageToken: z.string().min(1).optional(),
    unreachable: z.array(z.string()).optional(),
  });
  for (const id of fence.legacy) {
    try {
      const auth = await ownerHeaders(id);
      const params = new URLSearchParams({
        projection: 'full',
        maxResults: '100',
        fields: 'kind,nextPageToken,unreachable,jobs(configuration(jobType,query/query))',
      });
      params.append('stateFilter', 'pending');
      params.append('stateFilter', 'running');
      const pages = new Set<string>();
      for (;;) {
        const page = jobList.parse(await json(ctx, `${jobs}?${params}`, { headers: auth }));
        if (page.unreachable?.length) return pendingJob();
        for (const { configuration } of page.jobs ?? []) {
          if (configuration.query) {
            if (configuration.query.query.startsWith(`MERGE \`${table}\` t USING `))
              return pendingJob();
          } else if (!['LOAD', 'COPY', 'EXTRACT'].includes(configuration.jobType ?? ''))
            return pendingJob();
        }
        if (!page.nextPageToken) break;
        if (pages.has(page.nextPageToken)) return pendingJob();
        pages.add(page.nextPageToken);
        params.set('pageToken', page.nextPageToken);
      }
      await fence.checkedLegacy(id);
    } catch {
      return retry(
        'Unable to verify earlier BigQuery jobs. Restore the original job owner connection.',
        60,
      );
    }
  }
  const get = (job: BigQueryPendingJob, auth: Record<string, string>) =>
    json(
      ctx,
      `${jobs}/${encodeURIComponent(job.id)}?location=${encodeURIComponent(job.location)}&fields=${JOB_FIELDS}`,
      { headers: auth },
      false,
      true,
    );
  async function insert(job: BigQueryPendingJob, auth: Record<string, string>, write: boolean) {
    try {
      return await json(
        ctx,
        `${jobs}?fields=${JOB_FIELDS}`,
        {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({
            jobReference: { projectId: config.projectId, location: job.location, jobId: job.id },
            configuration: {
              labels: { ocmgr_operation: write ? 'write' : 'fence' },
              query: write ? query : { query: 'SELECT 1', useLegacySql: false },
            },
          }),
        },
        false,
        true,
      );
    } catch (error) {
      if (
        !(
          error instanceof Refusal &&
          error.outcome.status === 'skipped' &&
          error.outcome.code === 409
        )
      )
        throw error;
      return get(job, auth);
    }
  }
  const success = (resource: Record<string, unknown>): SinkOutcome => {
    const stats = record(record(record(resource.statistics).query).dmlStats);
    return {
      status: 'ok',
      response: {
        status: 200,
        body: {
          dmlStats: Object.fromEntries(
            ['insertedRowCount', 'updatedRowCount', 'deletedRowCount']
              .filter((k) => /^\d+$/.test(String(stats[k])))
              .map((k) => [k, String(stats[k])]),
          ),
        },
      },
    };
  };
  const terminal = (resource: Record<string, unknown>): SinkOutcome => {
    const issue = record(resource.status).errorResult;
    if (issue === undefined || issue === null) return success(resource);
    const failure = record(issue);
    if (
      [
        'backendError',
        'internalError',
        'rateLimitExceeded',
        'jobRateLimitExceeded',
        'quotaExceeded',
      ].includes(String(failure.reason))
    )
      return { ...retry('BigQuery job failed temporarily'), rolledBack: true };
    return {
      status: 'skipped',
      code: 422,
      repairable: true,
      issue: 'job_failed',
      reason: `BigQuery refused the operation. ${IAM}`,
      rolledBack: true,
    };
  };
  const principal = (credentials: Record<string, string>) =>
    createHash('sha256')
      .update(
        account.parse(JSON.parse(credentials.serviceAccountJson ?? '')).client_email.toLowerCase(),
      )
      .digest('hex');
  const previous = fence.previous;
  if (previous) {
    let resource: Record<string, unknown>;
    try {
      const auth = await ownerHeaders(previous.connectionId);
      try {
        resource = await get(previous, auth);
      } catch (error) {
        if (
          !(
            error instanceof Refusal &&
            error.outcome.status === 'skipped' &&
            error.outcome.code === 404
          )
        )
          throw error;
        // If the original submission is delayed in transit, only one of the
        // two inserts can ever win this job ID. Never advance on a 404 alone.
        if (principal(await fence.credentialsFor(previous.connectionId)) !== previous.principal)
          throw new Error('The previous job owner changed');
        resource = await insert(previous, auth, previous.fingerprint === fingerprint);
      }
    } catch {
      return retry(
        'Unable to settle the preceding BigQuery job. Restore access to its job and location.',
        60,
      );
    }
    if (record(resource.status).state !== 'DONE')
      return {
        ...pendingJob(),
        ...(previous.fingerprint === fingerprint ? { mayHaveWritten: true as const } : {}),
      };
    await fence.settle();
    if (
      previous.fingerprint === fingerprint &&
      record(record(resource.configuration).labels).ocmgr_operation === 'write'
    )
      return terminal(resource);
  }
  ctx.signal?.throwIfAborted();
  const job: BigQueryPendingJob = {
    id: `ocmgr_${randomUUID()}`,
    connectionId: ctx.connectionId,
    location: config.location,
    fingerprint,
    principal: principal(ctx.credentials),
  };
  await fence.reserve(job);
  let resource: Record<string, unknown>;
  try {
    resource = await insert(job, headers, true);
  } catch (error) {
    // A rejected insertion did not start a job. A lost reply keeps the ID.
    if (error instanceof Refusal && !error.ambiguous) {
      await fence.settle();
      throw error;
    }
    return { ...retry('BigQuery submission is unresolved'), mayHaveWritten: true };
  }
  try {
    for (let attempt = 0; record(resource.status).state !== 'DONE' && attempt < 25; attempt++) {
      if (tracingEnabled())
        await withSpan(
          'pacing.wait',
          'INTERNAL',
          {
            'pacing.reason': 'bigquery.poll',
            'pacing.planned_ms': 100,
          },
          () => delay(100, undefined, { signal: ctx.signal }),
        );
      else await delay(100, undefined, { signal: ctx.signal });
      resource = await get(job, headers);
    }
  } catch {
    return { ...pendingJob(), mayHaveWritten: true };
  }
  if (record(resource.status).state !== 'DONE') return { ...pendingJob(), mayHaveWritten: true };
  try {
    await fence.settle();
  } catch {
    return { ...retry('BigQuery job completion is unresolved'), mayHaveWritten: true };
  }
  return terminal(resource);
}
// Never attribute batch totals to one member. Keep missing or ambiguous
// statistics as an ordinary successful delivery without provider evidence.
function singleWrite(result: SinkOutcome, rows: number, ids: number): SinkOutcome {
  if (result.status !== 'ok' || rows !== 1 || ids !== 1) return result;
  const stats = record(record(record(result.response).body).dmlStats);
  const inserted = stats.insertedRowCount ?? '0',
    updated = stats.updatedRowCount ?? '0';
  return (stats.deletedRowCount ?? '0') === '0' &&
    ((inserted === '1' && updated === '0') || (updated === '1' && inserted === '0'))
    ? { ...result, providerReceipt: 'bigquery' }
    : result;
}
export async function invokeBigQuery(
  ctx: BigQueryContext,
  mapping: SinkMapping,
  rows: Record<string, unknown>[],
  deliveryIds: string[],
  verify = false,
): Promise<SinkOutcome> {
  ctx = {
    ...ctx,
    signal: ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)])
      : AbortSignal.timeout(30000),
  };
  let submitting = false;
  let submitted = false;
  try {
    const config = BigQueryConnectionConfig.parse(ctx.config);
    const token = await accessToken(ctx);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const root = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(config.projectId)}`;
    if (verify) {
      const tables = `${root}/datasets/${encodeURIComponent(config.dataset)}/tables`;
      const expected = bigquerySchema(mapping, ctx.verifyMergeMarker);
      let found: Record<string, unknown>;
      try {
        found = await json(ctx, `${tables}/${encodeURIComponent(bigqueryTable(config, mapping))}`, {
          headers,
        });
      } catch (e) {
        if (!(e instanceof Refusal) || e.outcome.status !== 'skipped' || e.outcome.code !== 404)
          throw e;
        try {
          found = await json(ctx, tables, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              tableReference: {
                projectId: config.projectId,
                datasetId: config.dataset,
                tableId: bigqueryTable(config, mapping),
              },
              schema: { fields: expected },
            }),
          });
        } catch (error) {
          if (
            !(error instanceof Refusal) ||
            error.outcome.status !== 'skipped' ||
            error.outcome.code !== 409
          )
            throw error;
          found = await json(
            ctx,
            `${tables}/${encodeURIComponent(bigqueryTable(config, mapping))}`,
            { headers },
          );
        }
      }
      const actual = record(found.schema).fields;
      const normalize = (fields: unknown[]) =>
        fields
          .map((f) => {
            const v = record(f);
            return `${v.name}:${({ INTEGER: 'INT64', BOOLEAN: 'BOOL' } as Record<string, string>)[String(v.type)] ?? v.type}:${v.mode ?? 'NULLABLE'}`;
          })
          .sort();
      // During rollout and rollback an old projection may safely omit just
      // this nullable Boolean. Opted-in writers require it, even on old tables.
      const signature = Array.isArray(actual) ? JSON.stringify(normalize(actual)) : undefined;
      if (
        signature !== JSON.stringify(normalize(expected)) &&
        !(
          mapping.subject === 'member' &&
          !ctx.verifyMergeMarker &&
          signature === JSON.stringify(normalize(bigquerySchema(mapping, true)))
        )
      )
        return {
          status: 'skipped',
          code: 422,
          repairable: true,
          reason: ctx.verifyMergeMarker
            ? `BigQuery member schema differs. Check the nullable BOOL merged column and all mapped columns. Existing tables are never altered. ${IAM}`
            : `BigQuery table schema differs; create a separate table matching this mapping. Existing tables are never altered. ${IAM}`,
        };
      return { status: 'ok', response: { status: 200, body: { targetColumns: 'present' } } };
    }
    const query = bigqueryMerge(config, mapping, rows);
    const fingerprint = snowflakeRequestId([...deliveryIds].sort().join(','), query);
    const body = JSON.stringify({
      ...query,
      location: config.location,
      requestId: fingerprint,
      timeoutMs: 1000,
    });
    if (Buffer.byteLength(body) > 9_500_000 || Buffer.byteLength(query.query) > 1_000_000)
      return {
        status: 'skipped',
        code: 413,
        localIssue: 'size',
        reason: 'BigQuery batch exceeds the request limit',
      };
    if (ctx.fence)
      return singleWrite(
        await runFencedQuery(ctx, ctx.fence, config, mapping, query, fingerprint, headers, root),
        rows.length,
        deliveryIds.length,
      );
    submitting = true;
    let result = await json(ctx, `${root}/queries`, { method: 'POST', headers, body });
    submitted = true;
    for (let attempt = 0; attempt < 25; attempt++) {
      if (result.jobComplete === true) {
        // QueryResponse.errors can contain warnings. Only terminal job status
        // proves failure; never convert an errors[] warning into lost delivery.
        if (Array.isArray(result.errors) && result.errors.length) {
          const id = z
            .string()
            .regex(/^[A-Za-z0-9_-]+$/)
            .parse(record(result.jobReference).jobId);
          await json(ctx, `${root}/jobs/${id}?location=${encodeURIComponent(config.location)}`, {
            headers,
          });
        }
        const stats = record(result.dmlStats);
        return singleWrite(
          {
            status: 'ok',
            response: {
              status: 200,
              body: {
                dmlStats: Object.fromEntries(
                  ['insertedRowCount', 'updatedRowCount', 'deletedRowCount']
                    .filter((k) => /^\d+$/.test(String(stats[k])))
                    .map((k) => [k, String(stats[k])]),
                ),
              },
            },
          },
          rows.length,
          deliveryIds.length,
        );
      }
      const id = z
        .string()
        .regex(/^[A-Za-z0-9_-]+$/)
        .parse(record(result.jobReference).jobId);
      if (tracingEnabled())
        await withSpan(
          'pacing.wait',
          'INTERNAL',
          {
            'pacing.reason': 'bigquery.poll',
            'pacing.planned_ms': 100,
          },
          () => delay(100, undefined, { signal: ctx.signal }),
        );
      else await delay(100, undefined, { signal: ctx.signal });
      result = await json(
        ctx,
        `${root}/queries/${id}?location=${encodeURIComponent(config.location)}`,
        { headers },
      );
    }
    return { ...retry('BigQuery query is still running'), mayHaveWritten: true };
  } catch (error) {
    if (error instanceof Refusal) {
      if (error.outcome.status === 'retry' && error.outcome.credentialRefused) {
        try {
          const sa = account.parse(JSON.parse(ctx.credentials.serviceAccountJson ?? ''));
          tokens.delete(
            createHash('sha256')
              .update(ctx.connectionId)
              .update('\0')
              .update(sa.client_email)
              .update('\0')
              .update(sa.private_key)
              .digest('hex'),
          );
        } catch {
          /* Invalid keys are not cached. */
        }
      }
      if (error.outcome.status === 'retry' && (submitted || (submitting && error.ambiguous)))
        return { ...error.outcome, mayHaveWritten: true };
      return error.outcome;
    }
    // No key, token, SQL, parameter, vendor prose or Zod input escapes.
    return {
      ...retry(
        'BigQuery transport or configuration failed; check identifiers, credentials and location',
      ),
      ...(submitting ? { mayHaveWritten: true as const } : {}),
    };
  }
}
