/**
 * The error envelope: `{error: {code, message, hint}}`, with the same codes the
 * CLI prints (AGENTS.md's table) so a person moving between `--json` output and
 * an HTTP response reads one vocabulary.
 *
 * A few codes exist only here, because the CLI has no notion of a caller:
 * `UNAUTHENTICATED`, `FORBIDDEN`, `RATE_LIMITED`, `REQUEST_TIMEOUT`, `PAYLOAD_TOO_LARGE` and
 * `PAYMENT_REQUIRED`. They are the only additions, and each maps to the status
 * that already means it.
 *
 * The compatibility router renders the same failures in Common Room's shapes
 * instead (`{reason, docs}` and the 429 `rateLimit` object) — see
 * `app.ts`. One classifier, two renderings.
 */

import { OAuthClientError, OAuthStateError } from '@ocmgr/connector-oauth';
import { DatabaseDeadlineError } from '@ocmgr/db';
import type { ErrorCode as EngineErrorCode, ErrorKind } from '@ocmgr/engine';
import { IntakeUnavailableError } from '@ocmgr/engine';
import { type PublicError, publicError, ToolAccessError, ToolLimitError } from '@ocmgr/mcp';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { restText } from './rest-text.js';

export type ApiErrorCode =
  | EngineErrorCode
  | 'TWO_FACTOR_REQUIRED'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'REQUEST_TIMEOUT'
  | 'PAYLOAD_TOO_LARGE'
  | 'PAYMENT_REQUIRED'
  | 'NOT_IMPLEMENTED';

export const STATUS: Record<ApiErrorCode, ContentfulStatusCode> = {
  USAGE: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  TWO_FACTOR_REQUIRED: 403,
  NOT_FOUND: 404,
  REQUEST_TIMEOUT: 408,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  // The billing gate, and nothing else (ADR 0018). 402 is the only status that
  // means "this is about money": a 403 would send a customer to look for a
  // permission they do not lack, and a 429 would make their client retry.
  PAYMENT_REQUIRED: 402,
  RATE_LIMITED: 429,
  // A server that cannot read its own configuration is not the caller's fault.
  CONFIG: 500,
  INTERNAL: 500,
  NOT_IMPLEMENTED: 501,
  CONNECTOR: 502,
  DATABASE: 503,
};

export interface ErrorBody {
  error: { code: ApiErrorCode; message: string; hint?: string; details?: unknown };
}

export class ApiError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string | PublicError,
    readonly hint?: string,
    readonly details?: unknown,
  ) {
    // publicError already rendered the classified message, including any literal name.
    super(typeof message === 'string' ? restText(message) : message.message);
    if (hint !== undefined) this.hint = restText(hint);
    if (Array.isArray(details))
      this.details = details.map((issue) =>
        issue && typeof issue.message === 'string'
          ? { ...issue, message: restText(issue.message) }
          : issue,
      );
    this.name = 'ApiError';
  }

  get status(): ContentfulStatusCode {
    return STATUS[this.code];
  }

  get body(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint !== undefined ? { hint: this.hint } : {}),
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

/** What to try next, over HTTP. The CLI's answers to the same questions name commands. */
const HINTS: Partial<Record<ErrorKind, string>> = {
  invalid_input: 'Check the request against GET /openapi.json.',
  member_not_found:
    'Find members with GET /v1/members?query=…; a merged id resolves to its survivor.',
  label_not_found:
    'List what exists with GET /v1/tags, /v1/segments, /v1/custom-fields or /v1/organisation-sets.',
  review_item_not_found: 'List the queue with GET /v1/review.',
  link_not_found: 'List this workspace’s merges with GET /v1/links.',
  identity_not_found:
    'GET /v1/members/{id} lists the member’s accounts; the split must name one of them.',
  pinned_link: 'A pinned merge is a person’s decision. Undo it with an admin key and a `reason`.',
  invalid_fragment_source:
    'Only a connector may claim a connector source; assert your own facts as "manual" or "api:<client>".',
  connection_not_found: 'This workspace has no such connection.',
  routing_rule_not_found: 'List this workspace’s rules with GET /v1/routing-rules.',
  routing_test_cooldown:
    'Wait the seconds in `Retry-After`. A test posts a real message into a real channel, so the limit is per rule rather than per key.',
  sink_not_found: 'List this workspace’s sinks with GET /v1/sinks.',
  sink_mapping_unknown: 'GET /openapi.json lists the mapping values accepted by POST /v1/sinks.',
  sink_test_cooldown:
    'Wait the seconds in `Retry-After`. A test writes a real record into a real CRM, so the limit is per sink rather than per key.',
  organisation_card_cooldown:
    'Wait the seconds in `Retry-After`. Each card posts a real message, so the limit is one per organisation rather than per key or destination.',
  agent_send_cooldown:
    'Wait the seconds in `Retry-After`. Each send starts a real agent run, so the limit is per member or organisation and destination rather than per key.',
  chart_renderer_busy:
    'Wait the seconds in `Retry-After` and ask again. Chart rendering has two slots per instance.',
  connector_failed:
    'Check credentials with GET /v1/connections/{id}; update credentials with PATCH /v1/connections/{id}, then POST /v1/connections/{id}/verify.',
  connector_setup:
    'GET /v1/connectors/{kind} lists the inputs. Store credentials and config with PATCH /v1/connections/{id}, then POST /v1/connections/{id}/verify.',
  routing_destination:
    'Choose a Slack Web API connection from GET /v1/connections. Store credentials.token with PATCH /v1/connections/{id}, then POST /v1/connections/{id}/verify.',
  routing_destination_not_team:
    'POST /v1/connections/{id}/backfill refreshes the member list; GET /v1/connections/{id}/discover lists destinations. Set teamDomains with PATCH /v1/settings or add the team tag with POST /v1/members/{id}/tags.',
  sink_connection:
    'Choose connection_id from GET /v1/connections; GET /v1/connectors/{kind} describes the required connector.',
  unique_violation: 'That value is already taken; use a different one.',
  database_unreachable: 'The database is unreachable. This is ours to fix; retry shortly.',
  migrations_missing: 'Ask the instance operator to apply database migrations.',
  internal: 'This is a bug in Datum. Please report it with the message.',
};

/**
 * How long a caller should wait, when the error says so.
 *
 * The cooldowns carry one. It is read off `details`
 * rather than off the error class because `apps/api` classifies through the
 * engine's one classifier and does not import its error types.
 */
export function retryAfterSeconds(api: ApiError): number | undefined {
  const d = api.details;
  if (typeof d !== 'object' || d === null) return undefined;
  const value = (d as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.ceil(value)
    : undefined;
}

/** Anything thrown inside a handler, as an `ApiError`. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof DatabaseDeadlineError) return toApiError(new IntakeUnavailableError());
  if (err instanceof IntakeUnavailableError)
    return new ApiError('DATABASE', err.message, undefined, {
      retryAfterSeconds: err.retryAfterSeconds,
    });
  if (err instanceof ToolAccessError) return new ApiError(err.code, err.message);
  if (err instanceof ToolLimitError) return new ApiError(err.code, err.message);
  if (err instanceof ApiError) return err;
  if (err instanceof OAuthStateError)
    return new ApiError(
      err.reason === 'session' ? 'FORBIDDEN' : 'NOT_FOUND',
      err.message,
      err.reason === 'session'
        ? 'finish the connection from the browser you started it in'
        : undefined,
    );
  if (err instanceof OAuthClientError)
    return new ApiError(
      err.reason === 'config' || err.reason === 'invalid_grant' ? 'USAGE' : 'CONNECTOR',
      err.message,
      'GET /v1/connectors/{kind} lists required inputs. Store credentials with PATCH /v1/connections/{id}, then POST /v1/connections/{id}/connect to authorise.',
    );
  const c = publicError(err, restText);
  if (c.kind === 'sink_not_verified') return new ApiError('USAGE', c);
  /*
   * The one kind that changes code on the way out.
   *
   * A test message asked for again too soon is `CONFLICT` to the CLI, which has
   * no other word for it, and a 429 here — because HTTP does have one, and a
   * client that understands `Retry-After` will wait the right length of time
   * without anybody reading the message.
   */
  if (
    c.kind === 'routing_test_cooldown' ||
    c.kind === 'sink_test_cooldown' ||
    c.kind === 'agent_send_cooldown' ||
    c.kind === 'organisation_card_cooldown' ||
    c.kind === 'chart_renderer_busy'
  ) {
    return new ApiError('RATE_LIMITED', c, HINTS[c.kind], c.details);
  }
  // The request format is only at fault when the request was refused as malformed.
  const hint = c.kind === 'invalid_input' && c.code !== 'USAGE' ? undefined : HINTS[c.kind];
  return new ApiError(c.code, c, c.hint ?? hint, c.details);
}

export const unauthenticated = (message: string, hint?: string): ApiError =>
  new ApiError('UNAUTHENTICATED', message, hint);

export const forbidden = (message: string, hint?: string): ApiError =>
  new ApiError('FORBIDDEN', message, hint);

export const badRequest = (message: string, hint?: string, details?: unknown): ApiError =>
  new ApiError('USAGE', message, hint, details);

export const notFound = (message: string, hint?: string): ApiError =>
  new ApiError('NOT_FOUND', message, hint);
