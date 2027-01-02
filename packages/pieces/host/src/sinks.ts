/**
 * The pieces host, in reverse: one sink action, through the same sandbox
 * (ADR 0028, ADR 0031).
 *
 * A sink action is `invokePiece({kind:'action'})` with a request the reviewed
 * mapping describes and the connection's credentials injected per call. It uses
 * the same subprocess, bounded environment and discarded stdout as ingestion.
 * This file interprets the answer:
 *
 * A rejected request normally returns `skipped`. For redact and dissolve
 * the engine holds that outcome unless the adapter proves absence. A 429
 * or 5xx returns `retry` with the requested wait.
 *
 * The credential never appears in an outcome. `callPiece` already refuses to
 * forward a piece's stderr, and the reasons this file produces are built from
 * the status and reviewed enum codes, never from provider prose or the request.
 */

import {
  fillSinkTokens,
  jsonPointer,
  nullableSinkColumns,
  type SinkAction,
  type SinkMapping,
  type SinkToken,
  sinkTransport,
} from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { type SnowflakeDiagnostic, safeVendorCodes } from '@ocmgr/pieces-runner';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';
import {
  type AnalyticsDeletion,
  AnalyticsDeletionReceipt,
  type AnalyticsEvent,
  type AnalyticsGroup,
  type AnalyticsWrite,
  analyticsAdapter,
  analyticsAdmissionExpired,
  dispatchAnalytics,
} from './analytics.js';
import {
  BigQueryConnectionConfig,
  type BigQueryFence,
  bigqueryTable,
  invokeBigQuery,
} from './bigquery.js';
import type { PieceMapping } from './catalogue.js';
import {
  callPiece,
  PieceCancelledError,
  PieceCapacityError,
  type PieceConfig,
  PieceHttpError,
  PieceInvocationError,
  type PieceRuntime,
  pieceFailureClass,
  pieceFailureDetails,
  readRetryAfterSeconds,
  snowflakeFailureReason,
} from './runtime.js';
import { invokeSheetAction } from './sheets.js';
import { type SinkDeliveryMetadata, warehouseSinkProps } from './sink-props.js';

export {
  ANALYTICS_TOPICS,
  AnalyticsSinkConfig,
  applySinkFields,
  builtinSinkDir,
  dissolveSinkFields,
  fillSinkTokens,
  isMemberWarehouse,
  isSqlWarehouse,
  loadSinkCatalogue,
  loadSinkMappingFile,
  nullableSinkColumns,
  ORGANISATION_PERSONAL_SINK_FIELDS,
  ORGANISATION_TOPICS,
  parseSinkMapping,
  redactSinkFields,
  redactWarehouseActivityFields,
  retiredWarehouseFields,
  SINK_ORGANISATION_SUBJECT_FIELDS,
  SINK_PERSONAL_FIELDS,
  SINK_SUBJECT_FIELDS,
  SINK_TOKENS,
  SinkAction,
  SinkField,
  SinkHeader,
  SinkMapping,
  SinkSample,
  SinkSubjectKind,
  SinkTransport,
  sampleProperties,
  sinkFieldTime,
  sinkKeyField,
  sinkMappingById,
  sinkSubjectFields,
  sinkTransport,
  sinkWrittenProperties,
  supportsWarehouseMergeMarker,
  UnknownSinkMappingError,
  WAREHOUSE_ACTIVITY_COLUMNS,
  WarehouseActivityConfig,
  WarehouseMemberConfig,
} from '@ocmgr/connector-catalogue';

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export type SinkOutcome =
  /** It worked. `farId` is the record's id over there, when the mapping asks for one. */
  | {
      status: 'ok';
      providerReceipt?: 'google-sheets' | 'bigquery' | 'postgres' | 'snowflake' | 's3';
      farId?: string;
      response: unknown;
      omittedFields?: string[];
    }
  /**
   * Normally final. For cleanup only the adapter can establish absence.
   * A repairable refusal warrants an earlier retry.
   */
  | {
      status: 'skipped';
      reason: string;
      code: number;
      repairable?: true;
      nothingToErase?: true;
      localIssue?: 'size' | 'validation' | 's3_history';
      /** Fixed diagnoses for adapter checks whose synthetic status is ambiguous. */
      issue?:
        | 'batch'
        | 'unconfirmed_record'
        | 'key_field'
        | 'record_id'
        | 'sheet_header'
        | 'sheet_ids'
        | 'sheet_limit'
        | 'sheet_metadata'
        | 'sheet_tab'
        | 'job_failed';
      /** An explicit HubSpot HTTP 400 validation refusal, never an ambiguous batch result. */
      hubspotValidationError?: true;
      /** Adapter proof that this atomic statement failed without a write. */
      rolledBack?: true;
      snowflake?: SnowflakeDiagnostic;
      /** Closed class from pieceFailureClass, never provider diagnostics. */
      failureClass?: string;
    }
  /**
   * Come back. `seconds` is the vendor's own `Retry-After` where it named one.
   * `paced` says this call made no request at all — the host held the delivery
   * back under a quota it keeps itself, or its worker had no capacity to run a
   * piece — so the attempt it was given is not spent. A Sheets check also sets
   * it when the tab changed between its reads: it wrote nothing and learned nothing.
   */
  | {
      status: 'retry';
      waitReason?: 'admission_deadline';
      reason: string;
      seconds: number;
      paced?: true;
      /** A refunded request could already have written into the destination. */
      mayHaveWritten?: true;
      amplitudeThrottle?: 'user' | 'project';
      analyticsThrottle?: 'user' | 'project' | 'privacy';
      credentialRefused?: true;
      /** A privacy response explicitly left some of this chunk unaccepted. */
      deletionIncomplete?: true;
      retryAfterExact?: true;
      deletionReceipt?: AnalyticsDeletion;
      /** Adapter proof that this atomic statement failed without a write. */
      rolledBack?: true;
      snowflake?: SnowflakeDiagnostic;
      /** Closed class from pieceFailureClass, never provider diagnostics. */
      failureClass?: string;
    };

/** How long a sink call may take. Shorter than a backfill page; it is one write. */
export const SINK_TIMEOUT_MS = 30_000;

/** The default wait when a vendor says "later" without saying how much later. */
export const SINK_DEFAULT_RETRY_SECONDS = 60;

/** A useful status-derived reason that cannot echo provider secrets or personal data. */
export function sinkReason(status: number, body?: unknown): string {
  const codes = safeVendorCodes(body);
  // Provider prose can echo credentials, request bodies and personal data. Only
  // status-derived text and reviewed enum codes cross this boundary into logs, audit and delivery rows.
  const reasons: Record<number, string> = {
    400: 'invalid request or property',
    401: 'credentials rejected',
    403: 'permission denied',
    404: 'record or property not found',
    409: 'record conflict',
    422: 'invalid field value',
    429: 'rate limited',
  };
  return `${status}${codes.length ? ` [${codes.join(', ')}]` : ''}: ${reasons[status] ?? (status >= 500 ? 'vendor service unavailable' : 'vendor refused the request')}`;
}

/** Whether a Salesforce describe answer still has a key field a record can be found by. */
export function salesforceKeyFieldIsUsable(response: unknown, keyProperty: string): boolean {
  const body = record(record(response).body);
  const fields = Array.isArray(body.fields) ? body.fields.map(record) : [];
  const field = fields.find(
    (f) => typeof f.name === 'string' && f.name.toLowerCase() === keyProperty.toLowerCase(),
  );
  return field?.externalId === true && field.unique === true && field.type === 'string';
}

export interface SinkInvocation {
  /** The reviewed sink mapping this action came from. */
  sink: SinkMapping;
  /** The piece mapping whose auth type and pin the sandbox uses. */
  piece: PieceMapping;
  action: SinkAction;
  tokens: Partial<Record<SinkToken, unknown>>;
  verifyMergeMarker?: boolean;
  runtime?: PieceRuntime;
  timeoutMs?: number;
  delivery?: SinkDeliveryMetadata;
  rows?: Record<string, unknown>[];
  deliveryIds?: string[];
  batchDeliveries?: SinkDeliveryMetadata[];
}

function lookupSalesforceRecord(
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
  fields: 'FirstName' | 'Id',
): Promise<SinkOutcome> {
  return invokeSinkAction(ctx, {
    ...input,
    action: {
      ...input.action,
      method: 'GET',
      body: undefined,
      query: { fields },
      ok_status: [200],
      far_id: undefined,
    },
  });
}

/**
 * Why a Salesforce 404 cannot be read as "no such record", or null if it can.
 *
 * Salesforce answers an incorrect external ID field with the same NOT_FOUND as a
 * record nobody holds, and a field deleted or hidden from the connecting user is
 * an incorrect one. Only a describe that still shows a working key field says
 * the record has gone; anything else leaves what was owed on the far side.
 */
async function salesforceKeyFieldProblem(
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
): Promise<SinkOutcome | null> {
  const check = input.sink.sink.key_property_check;
  const described =
    check === undefined ? undefined : await invokeSinkAction(ctx, { ...input, action: check });
  if (described?.status === 'retry') return described;
  if (described?.status === 'skipped' && described.code !== 404) return described;
  if (
    described?.status === 'ok' &&
    salesforceKeyFieldIsUsable(described.response, input.sink.sink.key_property)
  )
    return null;
  return {
    status: 'skipped',
    code: 404,
    repairable: true,
    issue: 'key_field',
    reason:
      '404: Salesforce found no record, and its key field is missing or not a unique External ID. Restore the field, then run sink verify.',
  };
}

/**
 * Run one action of one sink mapping.
 *
 * The mapping's piece must be the connection's piece. That check is here rather
 * than at `createSink` as well as there, because the connection can be edited
 * after the sink was made and "which code am I about to hand this credential
 * to?" is not a question to answer from a row written last month.
 */
export async function invokeSinkAction(
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
): Promise<SinkOutcome> {
  const outcome = tracingEnabled()
    ? await withSpan(
        'sink.action',
        'INTERNAL',
        {
          'sink.kind': input.sink.sink.kind,
          'sink.batch.size': input.rows?.length ?? 1,
        },
        () => runSinkAction(ctx, input),
      )
    : await runSinkAction(ctx, input);
  if (
    outcome.status === 'skipped' &&
    outcome.code === 404 &&
    input.sink.sink.piece === '@activepieces/piece-salesforce' &&
    input.action === input.sink.sink.actions.redact
  )
    return (await salesforceKeyFieldProblem(ctx, input)) ?? { ...outcome, nothingToErase: true };
  return outcome;
}

const notNullReason = (vendor: string, columns: string) =>
  `These ${vendor} columns must accept null, because Datum empties them when a value goes or a person is erased: ${columns}. Drop their NOT NULL constraint, then verify again.`;

/** The pinned run-query action returns the result rows directly. Never retain
 * arbitrary database output or infer a valid key from an HTTP success alone. */
function postgresCheckResult(result: unknown, key: string, markMerges: boolean): SinkOutcome {
  const row = Array.isArray(result) && result.length === 1 ? record(result[0]) : {};
  const refused = (reason: string): SinkOutcome => ({
    status: 'skipped',
    code: 422,
    repairable: true,
    reason,
  });
  if (Array.isArray(result) && result.length === 0)
    return refused('PostgreSQL target table not found. Check the database, schema and table name.');
  if (typeof row.columns_ok !== 'boolean')
    return refused(
      'PostgreSQL returned an unreadable table check. Verify the connection and retry.',
    );
  if (row.columns_ok !== true)
    return refused(
      markMerges
        ? 'Check all mapped PostgreSQL columns, including the nullable Boolean merged column.'
        : 'The PostgreSQL table is missing required columns. Check the mapped columns and status fields.',
    );
  if (typeof row.not_null === 'string' && row.not_null !== '')
    return refused(notNullReason('PostgreSQL', row.not_null));
  if (row.key_ok !== true)
    return refused(
      `PostgreSQL requires a non-deferrable primary key or unique index on ${key} alone, without a WHERE clause.`,
    );
  if (row.access_ok !== true)
    return refused(
      `Check PostgreSQL schema USAGE, SELECT and INSERT on the mapped columns, and UPDATE on all of them except ${key}.`,
    );
  return { status: 'ok', response: { status: 200, body: { targetColumns: 'present' } } };
}

async function runSinkAction(
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
): Promise<SinkOutcome> {
  if (input.sink.sink.piece !== input.piece.piece.name) {
    throw new Error(
      `sink mapping \`${input.sink.id}\` is for ${input.sink.sink.piece}, but this connection is ${input.piece.piece.name}`,
    );
  }
  if (
    input.sink.sink.kind === 'warehouse' &&
    input.delivery &&
    input.runtime?.warehouseDispatch &&
    input.action === input.sink.sink.actions.upsert &&
    (input.sink.sink.adapter === 'bigquery' ||
      ['@activepieces/piece-postgres', '@activepieces/piece-snowflake'].includes(
        input.sink.sink.piece,
      ))
  )
    return input.runtime.warehouseDispatch(ctx, input);
  // A non-batched call must release the finite readiness barrier before I/O.
  input.runtime?.warehouseDispatch?.settled?.(input.delivery?.id ?? '');
  const tokens = { key_property: input.sink.sink.key_property, ...input.tokens };
  const postgresCheck =
    input.sink.sink.piece === '@activepieces/piece-postgres' &&
    record(input.action.body).ocmgr_check === true;
  if (postgresCheck) {
    // A subsequent erasure can need every column, even on a filtered sink.
    const names = input.sink.fields.map((field) => field.to);
    names.push('version', input.sink.subject === 'organisation' ? 'dissolved' : 'redacted');
    if (input.verifyMergeMarker) names.push('merged');
    tokens.fields = Object.fromEntries(names.map((name) => [name, null]));
  }
  if (input.sink.sink.adapter === 'bigquery') {
    const run = (fence?: BigQueryFence) =>
      invokeBigQuery(
        {
          connectionId: ctx.connectionId,
          fence,
          config: Object.fromEntries(Object.entries(ctx.config).filter(([k]) => k !== 'enabled')),
          credentials: ctx.credentials,
          fetch: input.runtime?.bigqueryFetch,
          verifyMergeMarker: input.verifyMergeMarker,
          signal: ctx.signal,
        },
        input.sink,
        input.rows ?? [record(tokens.fields)],
        input.deliveryIds ?? [input.delivery?.id ?? 'verify'],
        input.action.path === '/verify',
      );
    const config = BigQueryConnectionConfig.parse(
      Object.fromEntries(Object.entries(ctx.config).filter(([k]) => k !== 'enabled')),
    );
    return input.runtime?.warehouseExecute && input.action.path !== '/verify'
      ? input.runtime.warehouseExecute(
          `${config.projectId}.${config.dataset}.${bigqueryTable(config, input.sink)}`,
          input.batchDeliveries ?? (input.delivery ? [input.delivery] : []),
          run,
        )
      : run();
  }
  if (input.sink.sink.kind === 'analytics') {
    const adapter = analyticsAdapter(input.sink.sink.adapter);
    const fields = record(tokens.fields);
    const stamp = {
      ...(typeof fields.insertId === 'string' ? { insertId: fields.insertId } : {}),
      ...(typeof fields.time === 'number' ? { time: fields.time } : {}),
    };
    const analyticsCtx = {
      backfill: fields.backfill === true,
      config: adapter.connectionConfig.parse(
        Object.fromEntries(Object.entries(ctx.config).filter(([key]) => key !== 'enabled')),
      ),
      credentials: ctx.credentials,
      ...((input.runtime?.analyticsFetch ?? input.runtime?.amplitudeFetch)
        ? { fetch: input.runtime?.analyticsFetch ?? input.runtime?.amplitudeFetch }
        : {}),
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(SINK_TIMEOUT_MS)])
        : AbortSignal.timeout(SINK_TIMEOUT_MS),
      now: () => new Date(ctx.now()),
      attempt: input.runtime?.analyticsAttempt ?? 1,
      ...(ctx.pieceAdmissionDeadline === undefined
        ? {}
        : { admissionDeadline: ctx.pieceAdmissionDeadline }),
    };
    const expired = analyticsAdmissionExpired(analyticsCtx);
    if (expired) return expired;
    if (input.action.path === '/verify') return adapter.verify(analyticsCtx);
    if (input.action === input.sink.sink.actions.redact) {
      // Only an explicitly empty list establishes absence.
      if (!Array.isArray(fields.user_ids))
        return {
          status: 'skipped',
          code: 400,
          localIssue: 'validation',
          reason: 'Missing analytics deletion list',
        };
      return adapter.requestDeletion(
        analyticsCtx,
        fields.user_ids as string[],
        AnalyticsDeletionReceipt.optional().parse(fields.deletion),
      );
    }
    const write: AnalyticsWrite =
      input.action === input.sink.sink.actions.merge
        ? {
            kind: 'identify',
            value: {
              ...stamp,
              userId: String(fields.userId),
              set: { ocmgr_member_id: tokens.key, ocmgr_merged_into: tokens.survivor },
            },
          }
        : fields.event
          ? {
              kind: 'event',
              value: fields.event as AnalyticsEvent,
              batch: fields.backfill === true,
            }
          : fields.group
            ? { kind: 'group', value: fields.group as AnalyticsGroup }
            : {
                kind: 'identify',
                value: {
                  ...stamp,
                  userId: String(fields.userId),
                  set: record(fields.properties),
                  ...(Array.isArray(fields.unset) ? { unset: fields.unset as string[] } : {}),
                },
              };
    if (input.runtime?.analyticsDispatch)
      return input.runtime.analyticsDispatch(adapter, analyticsCtx, write);
    return (
      (await dispatchAnalytics(adapter, analyticsCtx, [write]))[0] ?? {
        status: 'retry',
        seconds: 60,
        reason: 'Analytics returned no result',
      }
    );
  }

  // A spreadsheet has no upsert; the host composes its requests (`sheets.ts`).
  if (sinkTransport(input.action) === 'sheet') {
    return invokeSheetAction(ctx, {
      sink: input.sink,
      piece: input.piece,
      op: String((input.action.body as { op?: unknown } | undefined)?.op ?? ''),
      key: typeof tokens.key === 'string' ? tokens.key : '',
      fields:
        tokens.fields !== null && typeof tokens.fields === 'object'
          ? (tokens.fields as Record<string, unknown>)
          : {},
      ...(typeof tokens.survivor === 'string' ? { survivor: tokens.survivor } : {}),
      ...(typeof (input.action.body as { title?: unknown } | undefined)?.title === 'string'
        ? { title: (input.action.body as { title: string }).title }
        : {}),
      ...(input.runtime !== undefined ? { runtime: input.runtime } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
  }
  let omittedFields: string[] | undefined;
  let body =
    input.action.body === undefined ? undefined : fillSinkTokens(input.action.body, tokens);
  // Salesforce uses the external ID in the URL as the value on insert. Sending
  // that field in the PATCH body is INVALID_FIELD, even when the values agree.
  // A dissolution must clear it instead: resolve the existing record and PATCH
  // by its Salesforce ID, never upsert a replacement after the key is cleared.
  const salesforcePath =
    input.sink.sink.piece === '@activepieces/piece-salesforce' && input.action.method === 'PATCH'
      ? input.action.path?.match(
          /^(\/services\/data\/v[0-9]+\.[0-9]+\/sobjects\/(Contact|Account))\/\{key_property\}\/\{key\}$/,
        )
      : undefined;
  if (salesforcePath?.[1] && body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const values = body as Record<string, unknown>;
    const keyName = Object.keys(values).find(
      (name) => name.toLowerCase() === input.sink.sink.key_property.toLowerCase(),
    );
    if (keyName !== undefined) {
      if (values[keyName] === tokens.key) {
        const patch = { ...values };
        delete patch[keyName];
        body = patch;
        // A golden name is a single string. Never append it to a Salesforce
        // first name or guess where to split it. Erasure still owns LastName.
        if (
          salesforcePath[2] === 'Contact' &&
          input.action === input.sink.sink.actions.upsert &&
          Object.hasOwn(values, 'LastName')
        ) {
          const found = await lookupSalesforceRecord(ctx, input, 'FirstName');
          if (found.status === 'skipped' && found.code === 404) {
            // Create only. A concurrent insert must hit the unique constraint
            // instead of letting a blind upsert overwrite a split name.
            const problem = await salesforceKeyFieldProblem(ctx, input);
            if (problem) return problem;
            const created = await invokeSinkAction(ctx, {
              ...input,
              action: {
                ...input.action,
                method: 'POST',
                path: salesforcePath[1],
                ok_status: [201],
              },
            });
            // Lost the race: the record now exists, so the next attempt's
            // lookup finds it and PATCHes under the FirstName rule above.
            if (
              created.status === 'skipped' &&
              created.code === 400 &&
              created.reason.includes('DUPLICATE_VALUE')
            )
              return {
                status: 'retry',
                reason: `${created.reason} (created concurrently)`,
                seconds: 5,
              };
            return created;
          }
          if (found.status !== 'ok') return found;
          const first = record(record(found.response).body).FirstName;
          if (first !== null && first !== '') {
            // Missing or unreadable is not evidence that the field is empty.
            delete patch.LastName;
            omittedFields = ['LastName'];
          }
        }
      } else if (
        input.sink.subject === 'organisation' &&
        (values[keyName] === '' || values[keyName] === null)
      ) {
        const found = await lookupSalesforceRecord(ctx, input, 'Id');
        if (found.status === 'skipped' && found.code === 404) {
          // Salesforce answers an incorrect external ID field with the same
          // NOT_FOUND as a record nobody holds, so only a key field that still
          // works means the dissolution is already done. Otherwise the Account
          // keeps its headcount, and "sent" would be false.
          return (
            (await salesforceKeyFieldProblem(ctx, input)) ?? {
              status: 'ok',
              response: { status: 204 },
            }
          );
        }
        if (found.status !== 'ok') return found;
        const id = record(record(found.response).body).Id;
        const prefix = salesforcePath[2] === 'Account' ? '001' : '003';
        if (
          typeof id !== 'string' ||
          !/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(id) ||
          !id.startsWith(prefix)
        )
          return {
            status: 'skipped',
            code: 422,
            issue: 'record_id',
            reason: '422: Salesforce record lookup returned no usable ID',
          };
        const updated = await invokeSinkAction(ctx, {
          ...input,
          action: {
            ...input.action,
            path: `${salesforcePath[1]}/${id}`,
            ok_status: [200, 204],
          },
        });
        return updated.status === 'ok' ? { ...updated, farId: id } : updated;
      } else {
        throw new Error('Salesforce external-ID payload does not match the addressed record');
      }
    }
  }
  /*
   * Two shapes, and only one of them is a request.
   *
   * A CRM is an HTTP API and is reached through the piece's `custom_api_call`,
   * whose props are a method, a URL and a body. A warehouse is not: Snowflake's
   * `upsert_row`, Postgres's `run-query` and S3's `upload-file` are typed
   * actions with props of their own, and several of those pieces have no
   * `custom_api_call` at all. Composing an HTTP request for them would
   * send a `url` prop to an action that has no such prop — a call that returns
   * successfully and writes nothing, which is the worst failure a sink has.
   */
  const propsValue =
    sinkTransport(input.action) === 'props'
      ? warehouseSinkProps(
          input.sink.sink.piece,
          ctx.config,
          {
            ...(body as Record<string, unknown>),
            ...(postgresCheck ? { nullable: nullableSinkColumns(input.sink) } : {}),
          },
          input.delivery,
          input.rows,
          input.deliveryIds,
        )
      : {
          method: input.action.method,
          url: { url: String(fillSinkTokens(input.action.path, tokens, true)) },
          headers: {},
          queryParams: fillSinkTokens(input.action.query, tokens, false),
          ...(body === undefined
            ? { body_type: 'none' }
            : { body_type: 'json', body: { data: body } }),
          failsafe: false,
          timeout: Math.ceil((input.timeoutMs ?? SINK_TIMEOUT_MS) / 1000),
          followRedirects: false,
        };
  if (propsValue === undefined) {
    throw new Error(
      `sink action \`${input.action.action}\` is handed its body as props and has none`,
    );
  }
  let outcome: Awaited<ReturnType<typeof callPiece>>;
  try {
    outcome = await callPiece(
      input.piece,
      ctx,
      { kind: 'action', name: input.action.action, propsValue },
      input.runtime ?? {},
      input.timeoutMs ?? SINK_TIMEOUT_MS,
    );
  } catch (err) {
    if (err instanceof PieceCapacityError)
      return {
        status: 'retry',
        reason: err.message,
        failureClass: pieceFailureClass(err),
        seconds: err.retryAfterSeconds,
        paced: true,
        ...(err instanceof PieceCancelledError && err.dispatched && input.action.method !== 'GET'
          ? { mayHaveWritten: true }
          : {}),
      };
    if (record(input.action.body).ocmgr_check === true && err instanceof PieceInvocationError) {
      return {
        status: 'retry',
        seconds: SINK_DEFAULT_RETRY_SECONDS,
        reason: postgresCheck
          ? 'Could not inspect PostgreSQL metadata. Check the connection and catalogue access, then verify again.'
          : (snowflakeFailureReason(err.snowflake) ??
            'Could not inspect the Snowflake target. Check the connection and SELECT access, then verify again.'),
      };
    }
    const snowflake = pieceFailureDetails(err)?.snowflake;
    // A size error while reading a piece response can follow a write. Only
    // Snowflake's prepare stage proves this was the unsent request.
    if (
      err instanceof PieceInvocationError &&
      err.failure === 'too_large' &&
      snowflake?.stage === 'prepare' &&
      (input.action === input.sink.sink.actions.redact ||
        input.action === input.sink.sink.actions.dissolve)
    )
      return {
        status: 'skipped',
        code: 413,
        localIssue: 'size',
        reason: 'Snowflake cleanup exceeds the request size limit',
      };
    const diagnosticReason = snowflakeFailureReason(snowflake);
    const diagnostic = snowflake
      ? {
          snowflake,
          ...(snowflake.stage === 'decode' &&
          snowflake.httpStatus === 422 &&
          /^\d{6}$/.test(snowflake.providerCode ?? '') &&
          /^(22|23|42)[A-Z0-9]{3}$/.test(snowflake.sqlState ?? '')
            ? { rolledBack: true as const }
            : {}),
        }
      : {};
    if (err instanceof PieceHttpError) {
      return err.status >= 500
        ? {
            status: 'retry',
            ...diagnostic,
            failureClass: pieceFailureClass(err),
            reason:
              diagnosticReason ??
              sinkReason(
                err.status,
                err.vendorCodes.map((code) => ({ code })),
              ),
            seconds: SINK_DEFAULT_RETRY_SECONDS,
          }
        : {
            status: 'skipped',
            ...diagnostic,
            failureClass: pieceFailureClass(err),
            code: err.status,
            ...(input.sink.id === 'hubspot' &&
            err.status === 400 &&
            err.vendorCodes.includes('VALIDATION_ERROR')
              ? { hubspotValidationError: true as const }
              : {}),
            reason:
              diagnosticReason ??
              sinkReason(
                err.status,
                err.vendorCodes.map((code) => ({ code })),
              ),
          };
    }
    if (err instanceof ConnectorRateLimitError) {
      return {
        status: 'retry',
        ...diagnostic,
        failureClass: pieceFailureClass(err),
        reason: diagnosticReason ?? 'the vendor asked us to slow down',
        seconds: readRetryAfterSeconds({ 'retry-after': err.retryAfterSeconds }),
      };
    }
    throw err;
  }
  if (postgresCheck)
    return postgresCheckResult(
      outcome.result,
      input.sink.sink.key_property,
      input.verifyMergeMarker === true,
    );
  const raw = record(outcome.result);
  // Unwrap whichever shape arrives: the response envelope itself or a wrapper containing it.
  const result = Object.hasOwn(raw, 'response') ? record(raw.response) : raw;
  const status = Number(result.status ?? 200);
  const batch = record(result.body);
  if (Array.isArray(batch.notNull)) {
    const refusing = new Set(batch.notNull.map((name) => String(name).toUpperCase()));
    const columns = nullableSinkColumns(input.sink).filter((c) => refusing.has(c.toUpperCase()));
    if (columns.length)
      return {
        status: 'skipped',
        code: 422,
        repairable: true,
        reason: notNullReason('Snowflake', columns.map((c) => c.toUpperCase()).join(', ')),
      };
  }
  if (
    status === 207 &&
    (Number(batch.numErrors ?? 0) > 0 ||
      (Array.isArray(batch.errors) && batch.errors.length > 0) ||
      (input.action.far_id !== undefined && jsonPointer(result, input.action.far_id) == null))
  ) {
    return {
      status: 'skipped',
      code: 400,
      issue: 'batch',
      reason: `${sinkReason(400, result.body)} (batch response)`,
    };
  }
  if (input.action.ok_status.includes(status)) {
    // The warehouse batcher fans a result out to all its participants.
    // No single member can take credit for a shared result.
    const single =
      !input.rows && !input.deliveryIds && input.action === input.sink.sink.actions.upsert;
    const receipt = !single
      ? undefined
      : input.sink.id === 's3' && result.objectStored === true
        ? 's3'
        : input.sink.id === 'snowflake' && batch.singleRow === true
          ? 'snowflake'
          : input.sink.id === 'postgres' &&
              Array.isArray(outcome.result) &&
              outcome.result.length === 1 &&
              record(outcome.result[0]).datum_written === 1
            ? 'postgres'
            : undefined;
    const farId =
      input.action.far_id === undefined ? undefined : jsonPointer(result, input.action.far_id);
    return {
      status: 'ok',
      ...(receipt ? { providerReceipt: receipt } : {}),
      ...(farId === undefined || farId === null ? {} : { farId: String(farId) }),
      ...(omittedFields ? { omittedFields } : {}),
      /*
       * The unwrapped envelope, for the same reason the far id is read from it.
       *
       * `verifySink`'s `keyFieldIsUsable` navigates `.body` off this value, so a
       * wrapped success handed back raw reads `undefined` and refuses a key
       * property the far side just returned correctly — the half of the wrap
       * that is not the far id. One shape leaves here, whichever arrived.
       * It also leaves the pinned action's sibling `request`, which carries the
       * body we sent, out of what any caller can hold.
       */
      response: result,
    };
  }
  if (status === 429 || status >= 500) {
    return {
      status: 'retry',
      reason: sinkReason(status, result.body),
      seconds:
        status === 429 ? readRetryAfterSeconds(record(result.headers)) : SINK_DEFAULT_RETRY_SECONDS,
    };
  }
  return {
    status: 'skipped',
    code: status,
    reason: sinkReason(status, result.body),
    ...(input.sink.id === 'hubspot' &&
    status === 400 &&
    safeVendorCodes(result.body).includes('VALIDATION_ERROR')
      ? { hubspotValidationError: true as const }
      : {}),
  };
}

/**
 * A `PieceMapping` for a piece that only a *sink* names.
 *
 * Salesforce, Snowflake, Postgres and S3 are write-only: nothing ingests from
 * them, so they have no entry in `pieces/` and no `PieceHeader` to carry their
 * pin, their licence override or their auth type. The sink header carries those
 * instead, and this turns one into the shape `locatePiece`, `installPiece` and
 * `callPiece` already take — so a sink's piece is installed, integrity-checked
 * and sandboxed by exactly the code an ingest piece is, rather than by a second
 * path written for the write direction.
 *
 * `fallback` is the ingest mapping for the same package where there is one
 * (HubSpot), which stays authoritative: two pins for one package is how they
 * come apart.
 */
export function sinkPieceMapping(mapping: SinkMapping, fallback?: PieceMapping): PieceMapping {
  if (fallback !== undefined && fallback.piece.name === mapping.sink.piece) return fallback;
  if (mapping.sink.integrity === undefined && !mapping.sink.adapter) {
    throw new Error(
      `sink mapping \`${mapping.id}\` names ${mapping.sink.piece}, which no reviewed ingest ` +
        'mapping pins, and declares no `integrity` of its own. A piece with no digest is a piece ' +
        'with no pin.',
    );
  }
  if (mapping.sink.setup === undefined) {
    throw new Error(
      `sink mapping \`${mapping.id}\` names ${mapping.sink.piece}, which no reviewed ingest ` +
        'mapping pins, and declares no `setup` of its own. Without one there is no connection ' +
        'kind to hold the credential a sink writes with, so no sink could be created against it.',
    );
  }
  return {
    id: mapping.id,
    format: 'json',
    version: mapping.version,
    title: mapping.title,
    source_kind: 'generic',
    streams: {},
    samples: [],
    piece: {
      name: mapping.sink.piece,
      version: mapping.sink.version,
      integrity: mapping.sink.integrity,
      ...(mapping.sink.lockfile ? { lockfile: mapping.sink.lockfile } : {}),
      framework: '0.32.0',
      auth_type: mapping.sink.auth_type ?? 'CUSTOM_AUTH',
      auth_props: mapping.sink.auth_props,
      props: mapping.sink.props,
      backfill: [],
      triggers: [],
      setup: mapping.sink.setup,
      ...(mapping.sink.licence_override === undefined
        ? {}
        : { licence_override: mapping.sink.licence_override }),
    },
  } as unknown as PieceMapping;
}

/** Every action a sink mapping can run, for the install-time metadata check. */
export function sinkActionNames(mapping: SinkMapping): string[] {
  const actions = [
    ...Object.values(mapping.sink.actions),
    mapping.sink.key_property_check,
    mapping.sink.key_property_create,
    mapping.sink.provision?.action,
    mapping.sink.properties_check?.action,
  ];
  return [...new Set(actions.filter((a) => a !== undefined).map((a) => a.action))];
}
