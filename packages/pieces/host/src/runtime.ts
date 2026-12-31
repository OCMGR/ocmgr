import {
  type ConnectorContext,
  ConnectorRateLimitError,
  PieceCredentialError,
  SalesforceInstanceUrl,
} from '@ocmgr/core';
import {
  PieceInvocation,
  type PieceOutcome,
  type SnowflakeDiagnostic,
  safeSnowflakeDiagnostic,
  safeVendorCodes,
} from '@ocmgr/pieces-runner';
import type { z } from 'zod';
import type { AmplitudeDispatch } from './amplitude.js';
import type { AnalyticsDispatch } from './analytics.js';
import type { BigQueryFence } from './bigquery.js';
import type { PieceMapping } from './catalogue.js';
import { assertPieceEgress } from './egress.js';
import { locatePiece } from './install.js';
import { invokePiece, type PieceCancelled } from './invoke.js';
import { invokeS3Api, isS3Api } from './s3.js';
import type { SinkOutcome } from './sinks.js';
import { invokeSnowflakeSqlApi, isSnowflakeSqlApi } from './snowflake.js';
import type { WarehouseDispatch } from './warehouse-batch.js';

export type PieceConfig = { connector?: string; enabled: boolean; [key: string]: unknown };

export { readRetryAfterSeconds } from './retry-after.js';

/**
 * What a piece is handed as its auth, and nothing beside it.
 *
 * `ctx.credentials` is the connection's whole vault record: the inbound
 * gateway's own `secret` is in there, and so are `clientId`, `clientSecret` and
 * `refreshToken` wherever an OAuth flow stored them. Giving a `CUSTOM_AUTH`
 * piece the whole record would let it forge inbound deliveries for its own
 * connection. The mapping names only the credentials its auth needs; the
 * rest of the object is literals the recipe declares.
 */
export function authValue(m: PieceMapping, ctx: ConnectorContext<PieceConfig>): unknown {
  const c = ctx.credentials;
  if (m.piece.auth_type === 'OAUTH2') {
    let data: { instance_url: string } | undefined;
    if (m.piece.name === '@activepieces/piece-salesforce') {
      /*
       * `safeParse`, not `parse`. Every Salesforce action in the pinned bundle
       * builds its URL from `auth.data.instance_url`, and a connection whose
       * credentials lack that URL needs reconnecting. A `ZodError` here would
       * surface as `INTERNAL` on all three surfaces instead of naming the repair.
       */
      const endpoint = SalesforceInstanceUrl.safeParse(c.instance_url);
      if (!endpoint.success) {
        throw new PieceCredentialError(
          'this Salesforce connection has no usable instance URL, so its actions have no ' +
            'address to call. Reconnect it — `ocmgr connection connect <id>` — and the token ' +
            'exchange stores the per-org endpoint Salesforce returns beside the access token.',
        );
      }
      data = { instance_url: endpoint.data };
    }
    return {
      access_token: c.access_token ?? c.accessToken ?? c.token,
      token_type: 'Bearer',
      ...(data === undefined ? {} : { data }),
    };
  }
  const credentialValue = (source: string | string[]) =>
    (Array.isArray(source) ? source : [source]).map((key) => c[key]).find((value) => !!value);
  if (m.piece.auth_type === 'CUSTOM_AUTH')
    return {
      props: Object.fromEntries(
        Object.entries(m.piece.auth_props).map(([name, source]) => [
          name,
          source.credential === undefined
            ? substitute(source.value, ctx.config)
            : credentialValue(source.credential),
        ]),
      ),
    };
  const source = m.piece.auth_props.secret_text?.credential;
  return source === undefined ? (c.apiKey ?? c.token) : credentialValue(source);
}

export interface PieceRuntime {
  /** Test seams for the first-party adapters. Production uses policyFetch. */
  snowflakeFetch?: typeof fetch;
  s3Fetch?: typeof fetch;
  analyticsFetch?: typeof fetch;
  bigqueryFetch?: typeof fetch;
  warehouseDispatch?: WarehouseDispatch;
  warehouseExecute?: (
    table: string,
    receipts: { id: string; claim?: { attempt: number; until: string } }[],
    run: (fence: BigQueryFence) => Promise<SinkOutcome>,
  ) => Promise<SinkOutcome>;
  analyticsDispatch?: AnalyticsDispatch;
  analyticsAttempt?: number;
  amplitudeFetch?: typeof fetch;
  amplitudeDispatch?: AmplitudeDispatch;
  discoveryFetch?: typeof globalThis.fetch;
  invoke?(
    mapping: PieceMapping,
    invocation: z.infer<typeof PieceInvocation>,
    timeoutMs: number,
    /** Fires when a running call should be killed; see `callPiece`. */
    killSignal?: AbortSignal,
  ): Promise<PieceOutcome | PieceCancelled>;
}

export class PieceHttpError extends Error {
  constructor(
    readonly status: number,
    readonly vendorCodes: string[] = [],
    readonly snowflake?: SnowflakeDiagnostic,
  ) {
    super(`Piece HTTP request failed: ${status}`);
    this.name = 'PieceHttpError';
  }
}

export type PieceReadStage = 'read' | 'parents' | 'children' | 'replies';
export class PieceReadError extends Error {
  constructor(
    readonly stage: PieceReadStage,
    cause: unknown,
  ) {
    // Preserve the terminal exception; only pieceFailureDetails crosses a stored/log boundary.
    super(cause instanceof Error ? cause.message : 'Piece read failed', { cause });
    this.name = 'PieceReadError';
  }
}

export class PieceInvocationError extends Error {
  constructor(
    readonly failure: Extract<PieceOutcome, { ok: false }>['error'],
    readonly snowflake?: SnowflakeDiagnostic,
    /** The vendor did not answer in time, or not at all. */
    readonly unavailable = failure === 'timeout',
  ) {
    super(`Piece invocation failed: ${failure}`);
    this.name = 'PieceInvocationError';
  }
}

/** Closed metadata only: never a request, response body, stderr or provider message. */
export function pieceFailureDetails(error: unknown):
  | {
      stage?: PieceReadStage;
      failure?: Extract<PieceOutcome, { ok: false }>['error'];
      status?: number;
      reasons?: string[];
      snowflake?: SnowflakeDiagnostic;
    }
  | undefined {
  const details: NonNullable<ReturnType<typeof pieceFailureDetails>> = {};
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    if (e instanceof PieceReadError) details.stage ??= e.stage;
    if (e instanceof PieceInvocationError) details.failure ??= e.failure;
    if (
      e instanceof PieceInvocationError ||
      e instanceof PieceHttpError ||
      e instanceof PieceRateLimitError
    ) {
      const diagnostic = safeSnowflakeDiagnostic(e.snowflake);
      if (diagnostic) details.snowflake ??= diagnostic;
    }
    if (e instanceof PieceHttpError) {
      details.status ??= e.status;
      details.reasons ??= safeVendorCodes({ errors: e.vendorCodes.map((reason) => ({ reason })) });
    }
  }
  return Object.keys(details).length ? details : undefined;
}

/** Stored/logged failure identity: never provider text, SQL, values or names. */
export function pieceFailureClass(error: unknown): string {
  for (
    let e: unknown = error, depth = 0;
    e !== null && typeof e === 'object' && depth < 8;
    depth++
  ) {
    if (e instanceof PieceCancelledError) return 'piece:cancelled';
    if (e instanceof PieceCapacityError) return 'piece:capacity';
    const value = e as { code?: unknown; cause?: unknown };
    if (typeof value.code === 'string' && /^[0-9A-Z]{5}$/.test(value.code))
      return `sqlstate:${value.code}`;
    e = value.cause;
  }
  const detail = pieceFailureDetails(error);
  if (detail?.snowflake?.sqlState && /^[0-9A-Z]{5}$/.test(detail.snowflake.sqlState))
    return `sqlstate:${detail.snowflake.sqlState}`;
  if (detail?.failure) return `piece:${detail.failure}`;
  if (
    detail?.status &&
    Number.isInteger(detail.status) &&
    detail.status >= 100 &&
    detail.status <= 599
  )
    return `http:${detail.status}`;
  return 'unknown';
}

export const PIECE_BUSY_MESSAGE =
  'Piece worker is busy; processing will resume after capacity is available.';

/**
 * Local admission pressure must defer durable work, never fail a receipt
 * permanently. No vendor was asked, so it spends no vendor retry budget. Every
 * deferred job comes back through a database claim, and a queue already full
 * refuses at once, so the delay is long and jittered rather than a five-second
 * loop against a busy pool.
 */
export class PieceCapacityError extends ConnectorRateLimitError {
  constructor() {
    super(30 + Math.floor(Math.random() * 31));
    this.name = 'PieceCapacityError';
    this.message = PIECE_BUSY_MESSAGE;
  }
}

/** Connectors and the engine wrap what they catch, so walk the causes. */
export function isPieceCapacityError(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++)
    if (e instanceof PieceCapacityError) return true;
  return false;
}

export const PIECE_CANCELLED_MESSAGE =
  'Piece call stopped because the worker stopped or the job ran out of time; processing will resume.';

/**
 * The job's signal fired: a deploy, or pg-boss giving up on the job. Nothing about
 * the source, the sink or this worker's load is implied, so it is never recorded as
 * any of them. It is a capacity error so that every path that defers local pressure,
 * spending no attempt and no vendor budget, defers this too, and one that forgets it
 * still cannot call it a failure. Where capacity is named to a person, check for
 * this first.
 */
export class PieceCancelledError extends PieceCapacityError {
  constructor(readonly dispatched = false) {
    super();
    this.name = 'PieceCancelledError';
    this.message = PIECE_CANCELLED_MESSAGE;
  }
}

export function isPieceCancelledError(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++)
    if (e instanceof PieceCancelledError) return true;
  return false;
}

class PieceRateLimitError extends ConnectorRateLimitError {
  constructor(
    seconds: number,
    readonly snowflake?: SnowflakeDiagnostic,
  ) {
    super(seconds);
  }
}

/** Only the validated transport projection may enter a persisted delivery reason. */
export function snowflakeFailureReason(diagnostic: unknown): string | undefined {
  const safe = safeSnowflakeDiagnostic(diagnostic);
  if (!safe) return undefined;
  const repair =
    safe.recoveryBlocked === 'legacy_request_identity'
      ? ' This legacy delivery cannot safely choose a new request identity. Check the destination record and query history before creating a fresh delivery; retrying this receipt preserves its old identity.'
      : '';
  return `Snowflake transport failed: ${JSON.stringify(safe)}${repair}`;
}

/** `signal` after `graceMs`, for a call that may finish what it has started. */
function killAfterGrace(signal: AbortSignal | undefined, graceMs: number | undefined) {
  if (signal === undefined || !graceMs) return { kill: signal, dispose: () => {} };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    timer = setTimeout(() => controller.abort(), graceMs);
  };
  if (signal.aborted) start();
  else signal.addEventListener('abort', start, { once: true });
  return {
    kill: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', start);
    },
  };
}

export async function callPiece(
  m: PieceMapping,
  ctx: ConnectorContext<PieceConfig>,
  input: Partial<z.infer<typeof PieceInvocation>> & {
    kind: z.infer<typeof PieceInvocation>['kind'];
  },
  runtime: PieceRuntime = {},
  timeoutMs = 60000,
) {
  assertPieceEgress(m.piece, input.kind);
  if (ctx.signal?.aborted) throw new PieceCancelledError();
  const admissionWaitMs =
    ctx.pieceAdmissionDeadline === undefined ? undefined : ctx.pieceAdmissionDeadline - Date.now();
  if (admissionWaitMs !== undefined && admissionWaitMs <= 0) throw new PieceCapacityError();
  const invocation = PieceInvocation.parse({
    ...input,
    auth: authValue(m, ctx),
    authType: m.piece.auth_type,
    store: input.store ?? ctx.pieceStore ?? {},
  });
  const { kill, dispose } = killAfterGrace(ctx.signal, ctx.pieceCancelGraceMs);
  let outcome: PieceOutcome | PieceCancelled;
  try {
    if (runtime.invoke) {
      outcome = await runtime.invoke(m, invocation, timeoutMs, kill);
    } else if (isS3Api(m.piece.name, m.piece.version) && input.kind !== 'describe') {
      outcome = await invokeS3Api(invocation, ctx.config.prefix, timeoutMs, runtime.s3Fetch, kill);
    } else if (isSnowflakeSqlApi(m.piece.name, m.piece.version) && input.kind !== 'describe') {
      outcome = await invokeSnowflakeSqlApi(invocation, timeoutMs, runtime.snowflakeFetch, kill);
    } else {
      outcome = await invokePiece({
        piecesDir: async () => (await locatePiece(m)).root,
        name: m.piece.name,
        version: m.piece.version,
        invocation,
        timeoutMs,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(kill === undefined ? {} : { killSignal: kill }),
        ...(admissionWaitMs === undefined ? {} : { admissionWaitMs }),
      });
    }
  } finally {
    dispose();
  }
  if (!outcome.ok) {
    if (outcome.error === 'cancelled') throw new PieceCancelledError(outcome.dispatched === true);
    if (outcome.error === 'capacity') throw new PieceCapacityError();
    const diagnostic = safeSnowflakeDiagnostic(outcome.snowflake);
    const snowflake = diagnostic ? { ...diagnostic, failure: outcome.error } : undefined;
    if (outcome.error === 'http' && outcome.httpStatus !== undefined)
      throw new PieceHttpError(outcome.httpStatus, outcome.vendorCodes, snowflake);
    if (outcome.error === 'rate_limit')
      throw new PieceRateLimitError(outcome.retryAfterSeconds ?? 60, snowflake);
    throw new PieceInvocationError(
      outcome.error,
      snowflake,
      outcome.error === 'timeout' || outcome.unreachable === true,
    );
  }
  return outcome;
}

/**
 * Fill a recipe's `{prop}` placeholders from the connection's reviewed config.
 *
 * Encoded by default, because a placeholder in a path must stay one segment.
 * A query parameter is encoded by the piece's own client when the URL is built,
 * so `encode: false` there — Calendly's `user` is a URI, and encoding it twice
 * sends `https%253A…`, which names nobody.
 *
 * `encodeURIComponent` leaves `.` and `..` as they are, and the piece joins its
 * base with the relative path, so `/forms/{id}/x` with `..` for `id` would
 * normalise to `/x`. An encoded value that is a dot segment is refused rather
 * than sent; every shipped path value is pattern-checked without
 * dots already, so this is the second line.
 */
export function substitute(v: unknown, config: PieceConfig, encode = true): unknown {
  if (typeof v === 'string')
    return v.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_, key: string) => {
      const value = config[key];
      if (typeof value !== 'string') throw new Error('Missing piece recipe property');
      if (!encode) return value;
      const encoded = encodeURIComponent(value);
      if (encoded === '.' || encoded === '..')
        throw new Error('A piece recipe path value may not be a dot segment');
      return encoded;
    });
  if (Array.isArray(v)) return v.map((x) => substitute(x, config, encode));
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, substitute(x, config, encode)]),
    );
  return v;
}
