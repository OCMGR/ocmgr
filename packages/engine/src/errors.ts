import { TEAMS_USER_ID } from '@ocmgr/core';
import { MISSING_IMPORT_FILE } from './run-error.js';
/**
 * One classifier for everything the engine and its database can throw, so the
 * CLI and the REST API agree on what went wrong before they disagree on how to
 * say it.
 *
 * The split is deliberate. `classifyError` answers *what happened* — a stable
 * `kind`, the error code from AGENTS.md's table, the message and any structured
 * detail. What to suggest is the surface's business: the CLI says "run
 * `ocmgr members search`", the API says "GET /v1/members", and neither
 * belongs in the other. A separate `instanceof` ladder for each surface would
 * let their classifications drift.
 *
 * `kind` is what a caller switches on; `code` is what a caller *prints*. Two
 * kinds can share a code (`member_not_found` and `connection_not_found` are
 * both `NOT_FOUND`) because the code is the contract and the kind is the
 * reason.
 */

import { OAuthClientError } from '@ocmgr/connector-oauth';
import {
  BLOCKING_KEY_VERSION,
  ConnectorCheckpointError,
  ConnectorSetupError,
  IngestValidationError,
  MessageDeliveryError,
  PieceCredentialError,
  RequestRefusedError,
  SegmentFilterError,
} from '@ocmgr/core';
import { BoundedMcpError } from '@ocmgr/enrichment-mcp';
import {
  DestinationConfigError,
  DestinationEgressError,
  DestinationError,
  ErasedEventRetryError,
  InvalidEventCursorError,
  OutpostConfigError,
  OutpostNotConfiguredError,
  UnpublishedEventRetryError,
} from '@ocmgr/events';
import type { SinkSubjectKind } from '@ocmgr/pieces-host';
import {
  PieceInstallError,
  PieceNotInstalledError,
  pieceFailureDetails,
  UnknownSinkMappingError,
} from '@ocmgr/pieces-host';
import { VaultError, VaultWorkspaceNotFoundError } from '@ocmgr/vault';
import { ZodError, type z } from 'zod';
import { ChartRendererBusyError } from './chart-worker.js';
import { MAX_BULK_UNDO, SINK_ORGANISATION_TOPICS, SINK_TOPICS, TEAM_TAG } from './constants.js';
/** Raised by `matchIdentities` on a workspace whose stored keys are not at `BLOCKING_KEY_VERSION`. */
export class KeysBehindError extends Error {
  constructor() {
    super(
      `this workspace's blocking keys predate key version ${BLOCKING_KEY_VERSION}; they are rebuilt before it is matched`,
    );
    this.name = 'KeysBehindError';
  }
}

/** Expand union branches so nested mapping typos retain their paths. */
function flattenIssues(issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  return issues.flatMap((issue) => {
    // A discriminator that matches no branch has no branch problems to expand.
    if (issue.code !== 'invalid_union' || !issue.errors.some((branch) => branch.length > 0))
      return [issue];
    const distinct = new Map<string, z.core.$ZodIssue>();
    for (const inner of issue.errors.flatMap(flattenIssues))
      distinct.set(JSON.stringify([inner.path, inner.message]), inner);
    // A branch's paths start at the union, so name the field the union is in.
    return [...distinct.values()].map((inner) => ({
      ...inner,
      path: [...issue.path, ...inner.path],
    }));
  });
}

/** A vocabulary that is not one, or a status outside the vocabulary. */
export class SegmentStatusError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SegmentStatusError';
  }
}

/**
 * A bulk call over its cap: refused whole, with the count, before anything is
 * written. `message` replaces the default for a call whose caller did not name
 * the members — "send them in chunks" is advice for somebody who sent a list.
 */
export class BulkLimitError extends Error {
  constructor(
    readonly count: number,
    readonly limit: number,
    what: string,
    message?: string,
  ) {
    super(
      message ??
        `${what} takes at most ${limit} members in one call; this one named ${count}. Send them in chunks of ${limit}.`,
    );
    this.name = 'BulkLimitError';
  }
}

/** A remote caller may only import files staged under the operator's import root. */
export class PathOutsideImportRootError extends Error {
  constructor(readonly importRoot: string) {
    super(
      `path must name a file or folder inside the import directory (${importRoot}), not the directory itself or anything outside it`,
    );
    this.name = 'PathOutsideImportRootError';
  }
}

/** The vocabulary in AGENTS.md's error table. Every surface prints these. */
export const ERROR_CODES = [
  'FORBIDDEN',
  'USAGE',
  'CONFIG',
  'NOT_FOUND',
  'DATABASE',
  'CONNECTOR',
  'CONFLICT',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorKind =
  | 'note_author'
  | 'piece_not_installed'
  | 'vault_unavailable'
  | 'workspace_not_found'
  | 'invalid_input'
  | 'member_not_found'
  | 'label_not_found'
  | 'review_item_not_found'
  | 'review_decision_conflict'
  | 'merge_conflict'
  | 'webhook_setup_busy'
  | 'invalid_fragment_source'
  | 'link_not_found'
  | 'identity_not_found'
  | 'organisation_not_found'
  | 'invalid_team_domain'
  | 'audit_group_not_found'
  | 'bulk_undo_too_large'
  | 'pinned_link'
  | 'reserved_tag'
  | 'connection_not_found'
  | 'destination_not_found'
  | 'routing_rule_not_found'
  | 'events_not_configured'
  | 'routing_destination'
  | 'routing_destination_not_team'
  | 'member_card_destination'
  | 'routing_test_cooldown'
  | 'chart_renderer_busy'
  | 'sink_mapping_unknown'
  | 'sink_not_found'
  | 'sink_connection'
  | 'sink_topic'
  | 'sink_field'
  | 'sink_not_verified'
  | 'sink_test_cooldown'
  | 'agent_send_cooldown'
  | 'organisation_card_cooldown'
  | 'connector_failed'
  | 'connector_setup'
  | 'unknown_connector'
  | 'secret_in_config'
  | 'unique_violation'
  | 'database_unreachable'
  | 'keys_behind'
  | 'migrations_missing'
  | 'internal';

export interface ClassifiedError {
  kind: ErrorKind;
  code: ErrorCode;
  message: string;
  /** Structured context: Zod issues, the colliding column, the pg SQLSTATE. */
  details?: unknown;
  /** The hint the engine can give without knowing which surface is asking. */
  hint?: string;
}

interface PgError {
  code: string;
  detail?: string;
  table?: string;
  constraint?: string;
}

/**
 * SQLSTATEs that say the database was busy, not that the statement was wrong:
 * a deadlock or serialisation victim, a lock or statement timeout, too many
 * connections, a server shutting down or restarting, and every connection
 * exception (class 08). A lost connection can leave the commit outcome unknown;
 * the caller must check the durable receipt before scheduling more work.
 */
const TRANSIENT_SQLSTATES = new Set([
  '40001',
  '40P01',
  '55P03',
  '57014',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  '25006',
]);
/**
 * node-postgres reports these with no SQLSTATE: a pool or connection that gave out.
 *
 * The two "not queryable" ones are what most lost sessions actually surface as.
 * When the server ends a session mid-transaction (57P01 during a failover, a
 * reset socket under load), drizzle's `transaction()` answers the failed
 * statement or COMMIT with a ROLLBACK on the same dead client, and that
 * ROLLBACK's error replaces the original: `Failed query: rollback`, caused by
 * "Client has encountered a connection error and is not queryable". Unrecognised,
 * it skipped the intake retry and rendered as a 500 INTERNAL.
 */
const TRANSIENT_CONNECTION_MESSAGES = [
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Connection terminated',
  'Query read timeout',
  'Client has encountered a connection error and is not queryable',
  'Client was closed and is not queryable',
];
/**
 * How long a caller should wait before retrying after a transient database
 * failure (`Retry-After` over HTTP). Shared by intake's exhausted retries and
 * every other request that met a failover, a lost session or an overloaded pool.
 */
export const DATABASE_RETRY_AFTER_SECONDS = 5;
/** Whether `err`, or anything it wraps, is a database error worth retrying as it stands. */
export function transientDatabaseError(err: unknown): boolean {
  const code = pgError(err)?.code;
  if (code !== undefined)
    return TRANSIENT_SQLSTATES.has(code) || code.startsWith('08') || code === 'EPIPE';
  for (
    let e: unknown = err, depth = 0;
    e instanceof Error && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  )
    if (
      TRANSIENT_CONNECTION_MESSAGES.includes(e.message) ||
      ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(
        String((e as { code?: unknown }).code),
      )
    )
      return true;
  return false;
}

/** The first Postgres error in the cause chain, with the fields we report on. */
export function pgError(err: unknown): PgError | undefined {
  for (
    let e: unknown = err, depth = 0;
    typeof e === 'object' && e !== null && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  ) {
    const o = e as { code?: unknown; detail?: unknown; table?: unknown; constraint?: unknown };
    if (typeof o.code !== 'string' || !/^[0-9A-Z]{5}$/.test(o.code)) continue;
    return {
      code: o.code,
      ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
      ...(typeof o.table === 'string' ? { table: o.table } : {}),
      ...(typeof o.constraint === 'string' ? { constraint: o.constraint } : {}),
    };
  }
  return undefined;
}

/** Whether Postgres refused a time zone's name, wherever in the cause chain it says so. */
export function unknownTimeZone(err: unknown): boolean {
  for (
    let e: unknown = err, depth = 0;
    e instanceof Error && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  )
    if (
      (e as { code?: unknown }).code === '22023' &&
      /^time zone ".*" not recognized$/.test(e.message)
    )
      return true;
  return false;
}

export interface UniqueViolation {
  table?: string;
  constraint?: string;
  /** The column list Postgres named, e.g. `slug` or `workspace_id, kind`. */
  columns?: string;
  /** The value already in the table, e.g. `acme`. */
  value?: string;
}

/**
 * A unique-constraint violation (SQLSTATE 23505), with what collided.
 *
 * Postgres puts the pair in `detail` as `Key (slug)=(acme) already exists.`;
 * it is absent when the server is not sending detail, so both halves are
 * optional and callers fall back to the constraint name.
 */
export function uniqueViolation(err: unknown): UniqueViolation | undefined {
  const pg = pgError(err);
  if (pg?.code !== '23505') return undefined;
  const m = /^Key \((.+?)\)=\((.*)\) already exists/.exec(pg.detail ?? '');
  return {
    ...(pg.table !== undefined ? { table: pg.table } : {}),
    ...(pg.constraint !== undefined ? { constraint: pg.constraint } : {}),
    ...(m !== null ? { columns: m[1] as string, value: m[2] as string } : {}),
  };
}

export class OrganisationAliasError extends Error {
  readonly code = 'USAGE';
  constructor(message: string) {
    super(message);
    this.name = 'OrganisationAliasError';
  }
}

export class ActivityTagError extends Error {
  constructor(
    readonly code: 'USAGE' | 'NOT_FOUND',
    message: string,
  ) {
    super(message);
  }
}

/**
 * A custom field used on the wrong subject: an organisation-only field set on
 * a member, or a member-only one on a company. The caller's `USAGE` to fix,
 * not a 500 that says "a bug in ocmgr" (ADR 0037).
 */
export class CustomFieldSubjectError extends Error {
  readonly code = 'USAGE';
  constructor(message: string) {
    super(message);
    this.name = 'CustomFieldSubjectError';
  }
}

export { RequestRefusedError } from '@ocmgr/core';

export class PreviewChangedError extends RequestRefusedError {
  constructor() {
    super('CONFLICT', 'The reviewed selection has changed.', 'Preview again before confirming.');
  }
}

export class AccessServiceUnavailableError extends Error {}

export class UniqueConflictError extends RequestRefusedError {
  constructor(
    message: string,
    hint: string,
    readonly details: Required<Pick<UniqueViolation, 'columns' | 'constraint' | 'table'>>,
  ) {
    super('CONFLICT', message, hint);
  }
}

/** One-time CSV responses cannot be reconstructed from committed recipient hashes. */
export class PartialRecipientMintError extends Error {
  readonly kind: ErrorKind;
  readonly code: ErrorCode;
  readonly hint: string;

  constructor(
    failure: unknown,
    readonly batchId: string,
    readonly confirmed: number,
    readonly requested: number,
    readonly unconfirmed = 0,
  ) {
    const reason = failure instanceof RequestRefusedError ? ` ${failure.message}` : '';
    const uncertain = unconfirmed ? ` The commit outcome for ${unconfirmed} more is unknown.` : '';
    super(
      `Recipient mint ${batchId} stopped with ${confirmed} of ${requested} recipient links confirmed.${uncertain} Check the workspace mint audit before retrying.${reason}`,
    );
    this.name = 'PartialRecipientMintError';
    const { kind, code } = classifyError(failure);
    this.kind = kind;
    this.code = code;
    this.hint = [
      'Once database recovery is complete, look up this batch ID under tracked_link.recipients_committed in the workspace audit. Each receipt gives the cumulative count in after.confirmed. A retry mints new links.',
      failure instanceof RequestRefusedError ? failure.hint : undefined,
    ]
      .filter(Boolean)
      .join(' ');
  }
}

export class ManualConnectionError extends Error {
  constructor(
    readonly code: 'USAGE' | 'CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'ManualConnectionError';
  }
}

export class IntakeUnavailableError extends Error {
  readonly code = 'DATABASE';
  readonly retryAfterSeconds = DATABASE_RETRY_AFTER_SECONDS;
  constructor() {
    super('Intake database is temporarily unavailable. Retry this delivery.');
    this.name = 'IntakeUnavailableError';
  }
}

function pieceInstallHint({ npmCode, reason }: PieceInstallError): string {
  if (reason === 'missing') return 'npm was not found. Install npm or put it on PATH and retry.';
  if (reason === 'timeout')
    return 'The npm install reached its five-minute limit. Check the registry connection and retry.';
  if (reason) return `npm was stopped by ${reason}. Check the system logs before retrying.`;
  if (npmCode && ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(npmCode))
    return 'Check free disk space, quota and write permissions in the pieces and temporary directories.';
  return 'Check that npm is installed and that this machine can reach https://registry.npmjs.org, then run the command again.';
}

/** Drizzle includes bound parameters. Data and constraint errors can quote stored values too. */
function databaseMessage(err: unknown, { code, message }: ClassifiedError): string {
  const seen = new Set<object>();
  let database = code === 'DATABASE';
  let reported = message.includes('Failed query:') ? undefined : message;
  while (typeof err === 'object' && err !== null && seen.size < 8 && !seen.has(err)) {
    seen.add(err);
    const e = err as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      severity?: unknown;
      routine?: unknown;
    };
    if (typeof e.message === 'string' && e.message) {
      if (e.message.includes('Failed query:')) database = true;
      else reported ??= e.message;
    }
    // Providers can use the same five characters as a SQLSTATE.
    if (
      typeof e.code === 'string' &&
      /^(22|23)[0-9A-Z]{3}$/.test(e.code) &&
      (database || typeof e.severity === 'string' || typeof e.routine === 'string')
    )
      return e.code.startsWith('22')
        ? `The database rejected a value (${e.code}).`
        : `A database constraint was violated (${e.code}).`;
    err = e.cause ?? (err instanceof AggregateError ? err.errors[0] : undefined);
  }
  return reported ?? 'The database request failed.';
}

export function classifyError(err: unknown): ClassifiedError {
  const result = classify(err);
  if (result.kind === 'unique_violation') return result;
  if (
    result.code === 'DATABASE' ||
    err instanceof ConnectorError ||
    result.message.includes('Failed query:')
  )
    result.message = databaseMessage(err, result);
  return result;
}

function classify(err: unknown): ClassifiedError {
  if (err instanceof IntakeUnavailableError)
    return {
      kind: 'database_unreachable',
      code: 'DATABASE',
      message: err.message,
      details: { retryAfterSeconds: err.retryAfterSeconds },
    };

  if (err instanceof PartialRecipientMintError)
    return {
      kind: err.kind,
      code: err.code,
      message: err.message,
      hint: err.hint,
      details: {
        batchId: err.batchId,
        confirmed: err.confirmed,
        requested: err.requested,
        ...(err.unconfirmed > 0 && { unconfirmed: err.unconfirmed }),
      },
    };
  const checkpoint = err instanceof ConnectorError ? err.cause : err;
  if (err instanceof ConnectorError && err.cause instanceof ConnectorSetupError)
    return classifyError(err.cause);
  if (checkpoint instanceof IngestValidationError)
    return { kind: 'invalid_input', code: 'USAGE', message: checkpoint.message };
  if (checkpoint instanceof ConnectorCheckpointError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: checkpoint.message,
      hint: checkpoint.hint,
    };
  /*
   * The workspace's stored keys are being rebuilt to the current key version:
   * a state that passes, so not CONFLICT ("retrying will not help") and not
   * INTERNAL ("a bug"). DATABASE is the code for "the database is not ready for
   * this yet", and the hint says when it will be.
   */
  if (err instanceof KeysBehindError)
    return {
      kind: 'keys_behind',
      code: 'DATABASE',
      message: err.message,
      hint: 'The keys.rebuild job is rewriting them; `ocmgr jobs status --json` shows `.keys.staleKeys` falling to 0 and `.keys.behind` turning false. Retry then (`ocmgr match` also runs the rebuild itself first).',
    };
  if (err instanceof NoteAccessError)
    return { kind: 'note_author', code: 'FORBIDDEN', message: err.message };
  if (err instanceof CustomFieldSubjectError)
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  if (err instanceof AccessServiceUnavailableError)
    return {
      kind: 'connector_failed',
      code: 'CONNECTOR',
      message: err.message,
      hint: 'Retry shortly.',
    };
  if (err instanceof RequestRefusedError)
    return {
      kind: err instanceof UniqueConflictError ? 'unique_violation' : 'invalid_input',
      code: err.code,
      message: err.message,
      ...(err.hint === undefined ? {} : { hint: err.hint }),
      ...(err instanceof UniqueConflictError ? { details: err.details } : {}),
      ...(err instanceof MissingConnectionInputsError ? { details: { missing: err.missing } } : {}),
    };
  if (err instanceof ManualConnectionError)
    return {
      kind: err.code === 'USAGE' ? 'invalid_input' : 'unique_violation',
      code: err.code,
      message: err.message,
    };
  if (err instanceof ActivityTagError || err instanceof OrganisationAliasError)
    return {
      kind: err.code === 'USAGE' ? 'invalid_input' : 'label_not_found',
      code: err.code,
      message: err.message,
    };
  if (err instanceof PathOutsideImportRootError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      // Not "check the request against /openapi.json": the person reading this
      // typed a path into a form.
      hint: `Copy the file into ${err.importRoot} on the Datum server and name it there, or create a CSV source that uploads the file from your browser.`,
    };
  if (err instanceof ReportNotFoundError)
    return {
      kind: 'label_not_found',
      code: 'NOT_FOUND',
      message: err.message,
      hint: 'List reports with list_reports.',
    };
  /*
   * Both chart render slots are busy. `CONFLICT` for the routing test
   * cooldown's reason — something else holds what was asked for, and it is
   * worth asking again shortly — and the API renders it as a 429 with
   * `Retry-After` rather than a 400 that tells the caller to fix the report.
   */
  if (err instanceof ChartRendererBusyError)
    return {
      kind: 'chart_renderer_busy',
      code: 'CONFLICT',
      message: err.message,
      details: { retryAfterSeconds: err.retryAfterSeconds },
    };
  if (err instanceof AnalyticsQueryError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      hint: /^Missing parameter [0-9]+$/.test(err.message)
        ? `Supply params with a value for ${err.message.slice('Missing parameter '.length)}, or null for an intentionally empty parameter.`
        : err.hint,
    };
  if (err instanceof PresenceError)
    return {
      code: err.code,
      kind:
        err.code === 'NOT_FOUND'
          ? 'connection_not_found'
          : err.code === 'CONNECTOR'
            ? 'connector_failed'
            : 'invalid_input',
      message: err.message,
    };
  // The reason and status are ours; nothing the MCP server said is in them.
  if (err instanceof BoundedMcpError)
    return {
      kind: 'connector_failed',
      code: 'CONNECTOR',
      message: `The MCP server could not be read: ${err.reason}${err.status ? ` (HTTP ${err.status})` : ''}.`,
      hint: 'Check the server’s address and that its access is still valid, then try again.',
    };
  if (err instanceof NoteMentionError)
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  if (err instanceof NoteConflictError)
    return { kind: 'invalid_input', code: 'CONFLICT', message: err.message };
  /*
   * Two people (or two agents) provisioning the same connection's gateway at
   * once. `CONFLICT`, not `INTERNAL`: nothing is broken, something else is
   * simply holding the lease, and the message already says to retry shortly.
   */
  if (err instanceof WebhookSetupBusyError)
    return {
      kind: 'webhook_setup_busy',
      code: 'CONFLICT',
      message: err.message,
      hint: err.hint,
    };
  if (err instanceof MigrationSourceError)
    return {
      code: err.kind === 'auth' || err.kind === 'permission' ? 'USAGE' : 'CONNECTOR',
      kind: 'connector_failed',
      message:
        err.kind === 'auth' ? 'This Common Room connection is not authorised yet.' : err.message,
      hint:
        err.kind === 'auth'
          ? 'Use connect_connection and open the returned link as an owner, then inspect_migration with transport: mcp.'
          : 'Use inspect_migration to check access before resuming the migration.',
    };
  if (err instanceof MigrationStateError)
    return {
      code: err.code,
      kind: 'invalid_input',
      message: err.message,
      ...(err.code === 'NOT_FOUND' && err.message === 'Migration not found in this workspace.'
        ? { hint: 'Check the migration id: start_migration returns it.' }
        : {}),
    };
  if (err instanceof InboundNotFoundError)
    return {
      kind: 'connection_not_found',
      code: 'NOT_FOUND',
      message: err.message,
      hint: 'Find the delivery’s id with list_inbound.',
    };
  if (err instanceof InboundPayloadError)
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  if (err instanceof OAuthClientError)
    return {
      kind: err.reason === 'config' ? 'invalid_input' : 'connector_failed',
      code: err.reason === 'config' || err.reason === 'invalid_grant' ? 'USAGE' : 'CONNECTOR',
      message: err.message,
      hint: err.reason === 'busy' ? 'Retry shortly.' : 'Reconnect from Settings → Sources.',
    };
  if (err instanceof VaultWorkspaceNotFoundError)
    return { kind: 'workspace_not_found', code: 'NOT_FOUND', message: err.message };
  if (err instanceof VaultError)
    return {
      kind: 'vault_unavailable',
      code: 'CONFIG',
      message: err.message,
      hint: 'Run `ocmgr doctor --json` and check the configured master key IDs. Restore keys from the separate key backup if needed.',
    };
  if (err instanceof ConnectionConfigChangedError)
    return { kind: 'invalid_input', code: 'CONFLICT', message: err.message };
  if (err instanceof ConnectionSchemeDowngradeError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      hint: err.hint,
      details: [{ code: 'custom', path: [err.key], message: err.message }],
    };
  if (err instanceof ConnectionScopeChangeError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      details: [{ code: 'custom', path: [err.key], message: err.message }],
    };
  if (err instanceof ZodError) {
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: `invalid input: ${flattenIssues(err.issues)
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
      details: err.issues,
    };
  }
  if (err instanceof MemberNotFoundError) {
    return { kind: 'member_not_found', code: 'NOT_FOUND', message: err.message };
  }
  // A tag, segment or custom field the caller named and this workspace does not
  // have. One kind for the three: a surface says "no such tag" from the
  // message, and none of them is a different *class* of failure.
  if (
    err instanceof OrganisationSetNotFoundError ||
    err instanceof TagNotFoundError ||
    err instanceof SegmentNotFoundError ||
    err instanceof CustomFieldNotFoundError
  ) {
    return { kind: 'label_not_found', code: 'NOT_FOUND', message: err.message };
  }
  if (err instanceof ReviewItemNotFoundError) {
    return { kind: 'review_item_not_found', code: 'NOT_FOUND', message: err.message };
  }
  // The item is settled the other way, or the pair cannot take this decision:
  // the caller's to resolve, and retrying the same call will not help.
  // A manual merge naming the same member twice, or a member with no accounts.
  if (err instanceof MergeMembersInputError) {
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  }
  // A standing "not the same": the caller's to resolve, and
  // the hint says how; retrying the same call will not help.
  if (err instanceof MergeMembersConflictError) {
    return {
      kind: 'merge_conflict',
      code: 'CONFLICT',
      message: err.message,
      hint: err.hint,
      details: err.details,
    };
  }
  if (err instanceof ReviewDecisionConflictError) {
    return {
      kind: 'review_decision_conflict',
      code: 'CONFLICT',
      message: err.message,
      hint: err.hint,
    };
  }
  if (err instanceof InvalidFragmentSourceError) {
    return { kind: 'invalid_fragment_source', code: 'USAGE', message: err.message };
  }
  // A cursor this API did not mint is a caller error; classifying it
  // as `INTERNAL` would report the typo as a bug and log a stack on every probe.
  if (err instanceof InvalidCursorError || err instanceof InvalidEventCursorError) {
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  }
  /*
   * A saved filter that is not one (ADR 0025): a misspelled operator, a value
   * of the wrong shape, a segment that would contain itself.
   *
   * `USAGE`, and every problem carries the path it is at — `all[1].op` — which
   * is the whole point of the language being strict. Leaving it unclassified
   * would turn a filter typo into an `INTERNAL` error and log a stack for it.
   *
   * The filter language and its error live in core; `SegmentCycleError`
   * extends the same class so all filter failures keep this vocabulary.
   */
  if (err instanceof SegmentFilterError) {
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      details: { problems: err.problems },
    };
  }
  if (err instanceof InvalidInstantError) {
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      details: { field: err.field },
    };
  }
  // A link or an identity this workspace does not have — which is also what a
  // caller sees when the id belongs to somebody else's workspace, because RLS
  // means the row is not there rather than not permitted. `NOT_FOUND` is the
  // answer to both, and telling them apart is exactly what must not happen.
  if (err instanceof LinkNotFoundError) {
    return { kind: 'link_not_found', code: 'NOT_FOUND', message: err.message };
  }
  if (err instanceof IdentityNotFoundError) {
    return { kind: 'identity_not_found', code: 'NOT_FOUND', message: err.message };
  }
  if (err instanceof OrganisationNotFoundError) {
    return { kind: 'organisation_not_found', code: 'NOT_FOUND', message: err.message };
  }
  /*
   * `team_domains: ["acme"]` — a list item that is not a domain.
   *
   * `USAGE`, because it is a string the caller typed and the message already
   * says how to write it. Leaving it unclassified would turn a typo into an
   * `INTERNAL` error on every surface. The schema cannot catch it:
   * `team_domains` is `z.array(z.string())` on purpose, since
   * `@acme.io` and `https://acme.io/` are accepted and normalised.
   */
  if (err instanceof InvalidTeamDomainError) {
    return { kind: 'invalid_team_domain', code: 'USAGE', message: err.message };
  }
  // A group id naming an action this workspace never took — or one somebody
  // else's workspace did, which RLS makes indistinguishable, and deliberately.
  if (err instanceof AuditGroupNotFoundError) {
    return {
      kind: 'audit_group_not_found',
      code: 'NOT_FOUND',
      message: err.message,
      hint: err.hint,
    };
  }
  /*
   * A filter that selects more merges than one transaction should undo.
   *
   * `USAGE`, not `CONFLICT`: nothing is holding the rows, the call was simply
   * asked for too much at once, and the fix is a narrower window rather than a
   * retry. The hint names the three ways to narrow it.
   */
  if (err instanceof BulkUndoTooLargeError) {
    return {
      kind: 'bulk_undo_too_large',
      code: 'USAGE',
      message: err.message,
      details: { selected: err.selected, limit: err.limit },
      hint: err.hint,
    };
  }
  /*
   * A bulk call over its cap (ADR 0036). `USAGE`: nothing was written, the
   * call asked for too much at once, and the fix is to send it in chunks —
   * which the message says, with the count and the cap.
   */
  if (err instanceof BulkLimitError) {
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      details: { count: err.count, limit: err.limit },
    };
  }
  // A status vocabulary that is not one, or a status outside a segment's
  // vocabulary (ADR 0036). The caller's to fix; the message names the keys.
  if (err instanceof SegmentStatusError) {
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  }
  // `team` is a setting wearing a tag's clothes: renaming or deleting it would
  // move every count in the product without saying so. Retrying will not help,
  // and the message names the call that does what the caller probably meant.
  if (err instanceof ReservedTagError) {
    return {
      kind: 'reserved_tag',
      code: 'CONFLICT',
      message: err.message,
      details: { tag: err.tag },
    };
  }
  // A person pinned this merge. Not the caller's to undo without saying who
  // they are and why; retrying the same call will not help.
  if (err instanceof PinnedLinkError) {
    return { kind: 'pinned_link', code: 'CONFLICT', message: err.message, hint: err.hint };
  }
  if (err instanceof ConnectionNeedsReconnectError)
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      hint:
        err.action === 'backfill'
          ? `Reconnect it first (Settings → Sources, or \`ocmgr connection setup ${err.connectorKind}\` and \`ocmgr connection connect ${err.connectionId}\`), then run the backfill again.`
          : `Reconnect it (Settings → Sources, or \`ocmgr connection setup ${err.connectorKind}\` and \`ocmgr connection connect ${err.connectionId}\`): reconnecting is what makes it active again, and releases what it was holding.`,
    };
  if (err instanceof ConnectionNotFoundError) {
    return { kind: 'connection_not_found', code: 'NOT_FOUND', message: err.message };
  }
  if (err instanceof RoutingRuleNotFoundError) {
    return {
      kind: 'routing_rule_not_found',
      code: 'NOT_FOUND',
      message: err.message,
      hint: 'Find the rule by name or id with list_routing_rules.',
    };
  }
  // A rule whose trigger is not one (ADR 0036): the call's to fix, and the
  // message says which half — source or segment — it needs.
  if (err instanceof RoutingTriggerError) {
    return { kind: 'invalid_input', code: 'USAGE', message: err.message };
  }
  if (err instanceof DeliveryNotFoundError) {
    return { kind: 'routing_rule_not_found', code: 'NOT_FOUND', message: err.message };
  }
  /*
   * A destination that cannot carry a rule: no `chat:write`, a `slack-export`
   * import, a connection that is not Slack at all.
   *
   * `USAGE`, not `INTERNAL`. Every one of these is something the person
   * reading it can fix, and both messages already carry the steps — reporting
   * them as "a bug in ocmgr, retrying will not help; please report it"
   * would contradict the sentence immediately above it, and exit 1 instead of
   * 2. `hint` stays empty because the message *is* the hint here; the surfaces
   * would only be able to say something vaguer.
   */
  /*
   * Somebody asked Outpost a question on an instance that has no Outpost
   * (ADR 0017). `CONFIG`: it is a thing the operator turns on, the hint says how,
   * and every event is still recorded and readable in the meantime.
   */
  // A destination refused by the private-egress boundary: the
  // caller asked for a transport or an address this instance does not deliver
  // to, which retrying will not change.
  if (err instanceof DestinationEgressError)
    return { kind: 'invalid_input', code: 'USAGE', message: err.message, hint: err.hint };
  if (err instanceof DestinationConfigError)
    return { kind: 'invalid_input', code: 'USAGE', message: err.message, hint: err.hint };
  // The service said the named destination, event or attempt is not there;
  // a bare 404 from a mis-pathed OUTPOST_URL stays CONNECTOR.
  if (err instanceof DestinationError && err.notFound)
    return {
      kind: 'destination_not_found',
      code: 'NOT_FOUND',
      message: err.message,
      hint: err.hint,
    };
  if (err instanceof DestinationError)
    return { kind: 'connector_failed', code: 'CONNECTOR', message: err.message, hint: err.hint };
  if (err instanceof OutpostNotConfiguredError) {
    return {
      kind: 'events_not_configured',
      code: 'CONFIG',
      message: err.message,
      hint: err.hint,
    };
  }
  if (err instanceof OutpostConfigError) {
    return { kind: 'events_not_configured', code: 'CONFIG', message: err.message, hint: err.hint };
  }
  // History the delivery service never received: the call to make is the
  // explicit replay, not a retry.
  if (err instanceof UnpublishedEventRetryError) {
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: err.message,
      hint: err.hint,
      details: { eventId: err.eventId },
    };
  }
  // A redelivery of the pre-erasure body the delivery service kept (ADR 0016).
  if (err instanceof ErasedEventRetryError) {
    return {
      kind: 'merge_conflict',
      code: 'CONFLICT',
      message: err.message,
      hint: err.hint,
      details: {
        eventId: err.eventId,
        ...(err.redactedAt && { redactedAt: err.redactedAt.toISOString() }),
      },
    };
  }
  /*
   * A card sent to both a channel and a person, or to neither.
   *
   * `USAGE`: the call named no single destination, which is a caller's mistake
   * rather than anything about the workspace. The hint names the two fields and
   * the command that lists what can go in them.
   */
  if (err instanceof MemberCardDestinationError) {
    return {
      kind: 'member_card_destination',
      code: 'USAGE',
      message: err.message,
      hint: err.hint,
    };
  }
  if (err instanceof RoutingScopeError) {
    return {
      kind: 'routing_destination',
      code: 'USAGE',
      message: err.message,
      details: { connectionId: err.connectionId, scope: err.scope },
    };
  }
  if (err instanceof RoutingTokenMissingError) {
    return {
      kind: 'routing_destination',
      code: 'USAGE',
      message: err.message,
      details: { connectionId: err.connectionId },
    };
  }
  /*
   * Asked to post a test message again too soon.
   *
   * `CONFLICT` is the closest of the seven: something else already holds the
   * thing being asked for — here, the minute this rule's channel gets to
   * itself. Unlike the other conflicts it *is* worth retrying, later, which is
   * why the wait is in the message and in `details`; the API renders it as a
   * 429 with a `Retry-After`, which is the vocabulary an HTTP client already
   * has for exactly this.
   */
  if (err instanceof RoutingTestCooldownError) {
    return {
      kind: 'routing_test_cooldown',
      code: 'CONFLICT',
      message: err.message,
      details: { rule: err.rule, retryAfterSeconds: err.retryAfterSeconds },
    };
  }
  /*
   * A mapping id the catalogue does not have.
   *
   * `USAGE`: it is a name somebody typed, the message already lists the ones
   * that exist, and retrying will not change the answer. It is raised at the
   * call that would have stored it rather than at the first delivery, which is
   * the whole reason `create_sink` resolves the mapping before it writes a row.
   */
  if (err instanceof UnknownSinkMappingError) {
    return {
      kind: 'sink_mapping_unknown',
      code: 'USAGE',
      message: err.message,
      details: { mapping: err.id },
    };
  }
  /*
   * A sink, or a sink delivery, this workspace does not have — which is also
   * what somebody sees when the id belongs to another workspace, because RLS
   * makes the row absent rather than forbidden. Both answers are `NOT_FOUND`
   * and telling them apart is exactly what must not happen.
   */
  if (err instanceof SinkNotFoundError || err instanceof SinkDeliveryNotFoundError) {
    return { kind: 'sink_not_found', code: 'NOT_FOUND', message: err.message };
  }
  // A caller can choose the matching connector or repair its credentials.
  if (err instanceof SinkConnectionError) {
    return {
      kind: err.code === 'NOT_FOUND' ? 'connection_not_found' : 'sink_connection',
      code: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    };
  }
  /*
   * The connection is the right piece and its stored credential still cannot
   * be handed to it — a `piece:salesforce` connection with no `instance_url`,
   * which every action in that bundle builds its URL from.
   *
   * The same `sink_connection`/`USAGE` answer, because it is the same
   * sentence to the same person: the sink is fine, the connection behind it
   * needs reconnecting, and the message says which call does that. A kind of
   * its own would be a second row in every table for one more way of saying
   * "reconnect the connection".
   */
  if (err instanceof PieceNotInstalledError) {
    return { kind: 'piece_not_installed', code: 'CONFIG', message: err.message };
  }
  if (err instanceof PieceInstallError) {
    return {
      kind: 'connector_failed',
      code: 'CONNECTOR',
      message: err.message,
      hint: pieceInstallHint(err),
    };
  }
  if (err instanceof PieceCredentialError) {
    return { kind: 'sink_connection', code: 'USAGE', message: err.message };
  }
  if (err instanceof ConnectorSetupError) {
    return {
      kind: 'connector_setup',
      code: 'USAGE',
      message: err.message,
      hint: 'Use describe_connector for the required inputs; update_connection credentials or config, then verify_connection.',
    };
  }
  /*
   * A topic that is not a topic, and a property the mapping does not write.
   *
   * `USAGE` for `UnknownSinkMappingError`'s reason: both are names somebody
   * typed, both messages already list what the real ones are, and retrying will
   * not change either answer. Untyped, they would answer `INTERNAL` — "a bug in
   * ocmgr, please report it" — which is the wrong thing to tell somebody who
   * spelt `member.update`.
   */
  if (err instanceof SinkTopicError) {
    return {
      kind: 'sink_topic',
      code: 'USAGE',
      message: err.message,
      details: { topic: err.topic },
    };
  }
  if (err instanceof SinkFieldError) {
    return {
      kind: 'sink_field',
      code: 'USAGE',
      message: err.message,
      details: { field: err.field },
    };
  }
  /*
   * Enabling or testing a sink whose key property nobody has proved is there.
   *
   * `USAGE`: the caller must first run `ocmgr sink verify`, which the message
   * names. Retrying without verification cannot enable the sink.
   */
  if (err instanceof SinkNotVerifiedError) {
    return { kind: 'sink_not_verified', code: 'USAGE', message: err.message };
  }
  /*
   * The same member sent to the same agent again within the minute: `CONFLICT`
   * with the wait in `details`, as the two test cooldowns below are.
   */
  if (err instanceof OrganisationCardCooldownError) {
    return {
      kind: 'organisation_card_cooldown',
      code: 'CONFLICT',
      message: err.message,
      details: { organisationId: err.organisationId, retryAfterSeconds: err.retryAfterSeconds },
    };
  }
  if (err instanceof AgentSendCooldownError) {
    return {
      kind: 'agent_send_cooldown',
      code: 'CONFLICT',
      message: err.message,
      details: { retryAfterSeconds: err.retryAfterSeconds },
    };
  }
  /*
   * Asked to upsert a test record again within the minute.
   *
   * `CONFLICT`, exactly as the routing test's cooldown is: something else holds
   * the thing being asked for — here, the minute this sink's far side gets to
   * itself — and unlike the other conflicts it is worth retrying later, which is
   * why the wait is in `details` for the API to render as a `Retry-After`.
   */
  if (err instanceof SinkTestCooldownError) {
    return {
      kind: 'sink_test_cooldown',
      code: 'CONFLICT',
      message: err.message,
      details: { retryAfterSeconds: err.seconds },
    };
  }
  if (err instanceof RoutingDestinationError) {
    return {
      kind: 'routing_destination',
      code: 'USAGE',
      message: err.message,
      details: { connectionId: err.connectionId },
    };
  }
  // The caller can ingest the Slack user or mark their own staff as team.
  if (err instanceof RoutingDestinationNotTeamError) {
    return {
      kind: 'routing_destination_not_team',
      code: 'USAGE',
      message: err.message,
      details: { userId: err.userId, known: err.known },
    };
  }
  // The row is real but nothing can validate its config: a connection created
  // by a build that had a connector this one does not. `CONFIG` rather than
  // `NOT_FOUND`, because what is missing is on this side.
  if (err instanceof UnknownConnectorError) {
    return {
      kind: 'unknown_connector',
      code: 'CONFIG',
      message: err.message,
      details: { connectionId: err.connectionId, kind: err.kind },
    };
  }
  // A credential in a config. The names, never the values — and the hint says
  // which variables to export instead.
  if (err instanceof SecretInConfigError) {
    return {
      kind: 'secret_in_config',
      code: 'USAGE',
      message: err.message,
      hint: err.hint,
      details: { secrets: err.secrets },
    };
  }
  // The source is unreachable, the credentials are wrong or the export is
  // malformed: retry or fix the connection. Distinct from an engine bug, which
  // stays `INTERNAL`, so a caller can tell "try again" from "file a report".
  if (err instanceof ConnectorError) {
    return {
      kind: 'connector_failed',
      code: 'CONNECTOR',
      message: err.message,
      details: connectorDetails(err),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  // A name already taken is the caller's to fix, not the database's: it is not
  // a `DATABASE` failure and "check the connection string" is the wrong thing
  // to say. Generic on purpose — every unique constraint gets a `CONFLICT`
  // naming what collided; a caller with something better to suggest says so.
  const conflict = uniqueViolation(err);
  if (conflict !== undefined) {
    const what =
      conflict.columns !== undefined && conflict.value !== undefined
        ? `${conflict.columns} "${conflict.value}" already exists${conflict.table !== undefined ? ` in ${conflict.table}` : ''}`
        : // Postgres withholds `detail` for tables with row-level security.
          `the same value already exists${conflict.table !== undefined ? ` in ${conflict.table}` : ''}${conflict.constraint !== undefined ? ` (${conflict.constraint})` : ''}`;
    return { kind: 'unique_violation', code: 'CONFLICT', message: what, details: conflict };
  }
  const code = pgError(err)?.code;
  // Text Postgres cannot store: a NUL in a string (22021) or in jsonb (22P05),
  // or half of an emoji in jsonb (22P02, told from a bad cast by its detail).
  // The value is the caller's, so sending it again fails the same way. The
  // driver's message is the SQL with its parameters, so it is not repeated.
  if (
    code === '22021' ||
    code === '22P05' ||
    (code === '22P02' && /surrogate/.test(pgError(err)?.detail ?? ''))
  )
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message:
        'A value contains a character that cannot be stored or searched: NUL (U+0000) or an incomplete emoji.',
      hint: 'Remove that character and send the request again.',
    };
  // A zone the runtime knows and this Postgres does not: their zone data are
  // separate copies, of different ages.
  if (unknownTimeZone(err))
    return {
      kind: 'invalid_input',
      code: 'USAGE',
      message: 'The database does not know this time zone.',
      hint: 'Choose another zone with the same local time, such as Europe/Paris.',
    };
  // A failover, a lost session, a full pool or an overloaded server: retrying
  // later can succeed, so the caller is told when (503 with Retry-After) rather
  // than handed a 500 that reads as a bug. node-postgres reports most of these
  // without a SQLSTATE, so they are recognised by their own words too.
  const transient = transientDatabaseError(err);
  if (
    code !== undefined ||
    transient ||
    /ECONNREFUSED|ENOTFOUND|password authentication|does not exist/.test(message)
  ) {
    // "database X does not exist" and "role X does not exist" are the address or
    // the login being wrong, which no migration fixes.
    const wrongAddress = code === '3D000' || code === '28000';
    const missing =
      code === '42P01' || (!transient && !wrongAddress && /does not exist/.test(message));
    const details = {
      ...(code !== undefined ? { pgCode: code } : {}),
      ...(transient ? { retryAfterSeconds: DATABASE_RETRY_AFTER_SECONDS } : {}),
    };
    return {
      kind: missing ? 'migrations_missing' : 'database_unreachable',
      code: 'DATABASE',
      message,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  }
  return { kind: 'internal', code: 'INTERNAL', message };
}

export class AnalyticsQueryError extends TypeError {
  readonly code = 'USAGE';
  /**
   * What to do about it. The default is about a caller's SQL, which is most
   * of what this refuses; a refusal about a chart or a Home pin names its own,
   * because "narrow the date range" is no answer to a seventh pin.
   */
  readonly hint: string;
  constructor(
    message: string,
    hint = 'Use describe_analytics; narrow the date range and use only analytics views and documented SQL functions.',
  ) {
    super(message);
    this.hint = hint;
  }
}

/** The hint for a refused or unrenderable chart: what a chart may say. */
export const CHART_HINT =
  'A chart reads only the report’s rows (data: {name: "rows"}) in a named palette, with no URLs, expressions, images or styling. Fix the Vega-Lite spec, aggregate the rows, or export CSV.';

export class ReportNotFoundError extends Error {
  constructor() {
    super('Report not found in this workspace');
  }
}

/**
 * A backfill asked of a connection that cannot read its source: disconnected,
 * or waiting for reauthorisation. A pause is not one: an explicit
 * backfill runs while paused.
 */
export class ConnectionNeedsReconnectError extends Error {
  constructor(
    readonly connectionId: string,
    readonly status: string,
    /**
     * What was refused. A status change too: resuming a connection that cannot
     * authenticate would release everything held behind it against a dead
     * credential, and pausing one would let a later resume do exactly that.
     */
    readonly action: 'backfill' | 'resume' | 'pause' = 'backfill',
    readonly connectorKind: string = '<kind>',
  ) {
    const state = status === 'needs_reauth' ? 'waiting to be reauthorised' : 'disconnected';
    super(
      action === 'backfill'
        ? `connection ${connectionId} is ${state}, so a backfill cannot read its source`
        : `connection ${connectionId} is ${state}; only reconnecting it changes that, so it cannot be ${action === 'resume' ? 'resumed' : 'paused'}`,
    );
    this.name = 'ConnectionNeedsReconnectError';
  }
}

export class ConnectionNotFoundError extends Error {
  constructor(readonly connectionId: string) {
    super(`connection ${connectionId} not found in this workspace`);
    this.name = 'ConnectionNotFoundError';
  }
}

/**
 * A connector threw while fetching a page. Distinguishes "the source is
 * unreachable / credentials are wrong / the export is malformed" (retry or fix
 * the connection) from an engine bug; the CLI maps it to `CONNECTOR`, exit 5.
 */
export class ConnectorError extends Error {
  /** The provider's machine code (`missing_scope`, `ECONNREFUSED`), when it has that shape. */
  readonly providerCode?: string;
  /** The HTTP status the provider answered with, when there was one. */
  readonly status?: number;
  constructor(
    readonly connectorName: string,
    /** `read`: a re-read of events already ingested, as tone evaluation makes. */
    readonly stage: 'backfill' | 'verify' | 'discover' | 'read',
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`${connectorName} ${stage} failed: ${detail}`, { cause });
    this.name = 'ConnectorError';
    const provider = providerFailure(cause);
    if (provider.providerCode !== undefined) this.providerCode = provider.providerCode;
    if (provider.status !== undefined) this.status = provider.status;
  }
}

/** Slack's `error` vocabulary and the like: short snake_case, never prose. */
const PROVIDER_CODE = /^[a-z][a-z0-9_]{1,47}$/;
/** Node's system and library codes: `ECONNREFUSED`, `ERR_INVALID_URL`. */
const SYSTEM_CODE = /^E[A-Z0-9_]{2,30}$/;

/**
 * What a remote caller or a stored reason may say about a provider's refusal:
 * a code in one of two closed shapes and an HTTP status, read off the first
 * error in the cause chain that carries them. A provider's
 * message is free text that can echo a token or a body, so it is never read;
 * a `code` that is not a bare identifier (a sentence, a URL, a SQLSTATE) is
 * dropped rather than trimmed.
 */
export function providerFailure(err: unknown): { providerCode?: string; status?: number } {
  const found: { providerCode?: string; status?: number } = {};
  for (
    let e: unknown = err, depth = 0;
    typeof e === 'object' && e !== null && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  ) {
    const o = e as { code?: unknown; status?: unknown };
    if (
      found.providerCode === undefined &&
      typeof o.code === 'string' &&
      (PROVIDER_CODE.test(o.code) || SYSTEM_CODE.test(o.code))
    )
      found.providerCode = o.code;
    if (
      found.status === undefined &&
      typeof o.status === 'number' &&
      Number.isInteger(o.status) &&
      o.status >= 100 &&
      o.status <= 599
    )
      found.status = o.status;
  }
  return found;
}

/** The structured half of a connector failure: safe on every surface. */
export function connectorDetails(err: ConnectorError): {
  connector: string;
  stage: string;
  providerCode?: string;
  status?: number;
} {
  return {
    connector: err.connectorName,
    stage: err.stage,
    ...(err.providerCode !== undefined ? { providerCode: err.providerCode } : {}),
    ...(err.status !== undefined ? { status: err.status } : {}),
  };
}

/** No connector is registered for this row's kind, so nothing can validate it. */
export class UnknownConnectorError extends Error {
  constructor(
    readonly connectionId: string,
    readonly kind: string,
  ) {
    super(`connection ${connectionId} has no registered connector for kind ${kind}`);
    this.name = 'UnknownConnectorError';
  }
}

/** Provider account IDs must never be reassigned to another community. */
export class ConnectionScopeChangeError extends Error {
  constructor(
    readonly key: string,
    connectorName?: string,
  ) {
    super(
      connectorName === 'piece:postgres'
        ? 'Create a new Postgres connection to change the host, port or database.'
        : 'Create a new connection to change the provider community or identity scope.',
    );
    this.name = 'ConnectionScopeChangeError';
  }
}

/**
 * An update would move an instance URL from https to http. Refused on an
 * existing connection even when it names the same instance, to keep its
 * credentials protected by TLS.
 */
export class ConnectionSchemeDowngradeError extends Error {
  constructor(readonly key: string) {
    super(`${key} may not move from https to http on an existing connection.`);
    this.name = 'ConnectionSchemeDowngradeError';
  }
  get hint(): string {
    return `Keep the https URL for ${this.key}. If the instance really serves only plain http, create a new connection for it.`;
  }
}

/** A config carried a credential. Named inputs, never the value. */
export class SecretInConfigError extends Error {
  constructor(readonly secrets: readonly { name: string; env: string | null }[]) {
    super(`config must not carry secrets: ${secrets.map((s) => s.name).join(', ')}`);
    this.name = 'SecretInConfigError';
  }
  /** Store values in the vault; name only real environment fallbacks. */
  get hint(): string {
    const names = this.secrets.map((s) => `credentials.${s.name}`).join(', ');
    const flags = this.secrets.map((s) => `--secret ${s.name}=<value>`).join(' ');
    const fallback = this.secrets.flatMap((s) => (s.env ? [s.env] : [])).join(', ');
    return `Send ${names} when you create or update the connection (CLI: \`${flags}\`${fallback ? `; environment fallback: ${fallback}` : ''}) and remove those keys from config.`;
  }
}

/** A prepared update must not overwrite a config changed during file I/O. */
export class ConnectionConfigChangedError extends Error {
  constructor() {
    super(
      'Connection configuration changed while this operation was running; read it again and retry.',
    );
    this.name = 'ConnectionConfigChangedError';
  }
}

export class InvalidFragmentSourceError extends Error {
  constructor(readonly source: string) {
    super(
      `fragment source must be "manual", "enrichment:<provider>" or "api:<client>", got "${source}"`,
    );
    this.name = 'InvalidFragmentSourceError';
  }
}

/**
 * Another `prepare_connection_webhook` holds this connection's 120-second lease,
 * or its credentials moved under this attempt.
 *
 * A typed class rather than a bare `Error`, which `classifyError` would treat
 * as `INTERNAL`. It is a `CONFLICT` — something else holds the thing being
 * asked for — which is exit 6 and 409, and unlike the other conflicts it *is*
 * worth retrying, which is what the hint says.
 */
export class WebhookSetupBusyError extends Error {
  readonly hint = 'Another webhook setup for this connection is in flight; retry in a minute.';
}

export class InboundNotFoundError extends Error {
  constructor() {
    super('Inbound delivery not found in this workspace');
  }
}

export class InboundPayloadError extends Error {}
/**
 * Parsing an instant a caller sent, so a bad one is the caller's mistake and
 * not the server's.
 *
 * `new Date('last tuesday')` is an `Invalid Date` rather than a throw, and
 * drizzle serialises it as `Invalid Date` or throws a `RangeError` deep in the
 * driver — either way the caller gets a 500 and the log gets a bug report for
 * something that was never a bug. The REST surface is protected by
 * `z.iso.datetime()`, but the engine is called directly by the CLI too, and the
 * validation belongs where every caller passes through.
 */

/** A `since` (or any other instant) that is not one. Classified as `USAGE`. */
export class InvalidInstantError extends Error {
  constructor(
    readonly field: string,
    readonly value: string,
  ) {
    super(`${field} is not an ISO 8601 instant: ${JSON.stringify(value)}`);
    this.name = 'InvalidInstantError';
  }
}

/**
 * `evaluate_judgment` with no provider to ask: the operator has not set one,
 * or the workspace opted out. `CONFIG` on every surface: a plain `Error`
 * would misclassify the ordinary state of judgment being off as `INTERNAL`.
 */
export class JudgmentProviderUnavailableError extends RequestRefusedError {
  constructor(readonly reason: string) {
    super('CONFIG', reason, 'See https://ocmgr.com/docs/members/matching-rules.');
    this.name = 'JudgmentProviderUnavailableError';
  }
}

/**
 * The one tag name the vocabulary does not own.
 *
 * `team` is a *setting* wearing a tag's clothes: `isTeamMemberSql` matches on
 * the name, and every headline count in the product is "the community without
 * the team in it". Renaming it therefore does not rename a label — it silently
 * puts every contractor and founder carrying it back into the community counts,
 * with nothing on any screen to say why the number moved. Deleting it drops the
 * assignments outright, which is the same thing and unrecoverable.
 *
 * So the two calls that could do it refuse, by name and in both directions:
 * `team` cannot be renamed away, and no other tag can be renamed *into* it —
 * a second row called `team` would make "who is staff" depend on which of them
 * a query happened to find.
 */
export class ReservedTagError extends Error {
  constructor(
    readonly tag: string,
    what: string,
  ) {
    super(
      `"${TEAM_TAG}" is reserved: it is what marks somebody as one of the workspace’s own, so it cannot be ${what}. Remove it from the people who should not carry it (untag_member), or change the workspace’s team domains instead.`,
    );
    this.name = 'ReservedTagError';
  }
}

export class TagNotFoundError extends Error {
  constructor(readonly tag: string) {
    super(`no tag ${tag} in this workspace`);
    this.name = 'TagNotFoundError';
  }
}

export class SegmentNotFoundError extends Error {
  constructor(readonly segment: string) {
    super(`no segment ${segment} in this workspace`);
    this.name = 'SegmentNotFoundError';
  }
}

export class CustomFieldNotFoundError extends Error {
  constructor(readonly field: string) {
    super(`no custom field ${field} in this workspace`);
    this.name = 'CustomFieldNotFoundError';
  }
}

export class NoteConflictError extends Error {
  readonly code = 'CONFLICT';
}

export class NoteMentionError extends Error {
  readonly code = 'USAGE';
}

/** A call this cannot take: no reason, or a member with no accounts. */
export class MergeMembersInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeMembersInputError';
  }
}

/** The pair cannot be merged as asked: a "not the same" stands, or the cap. */
export class MergeMembersConflictError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'MergeMembersConflictError';
  }
}

/** Explicit writes cannot revive a permanent erasure tombstone. */
export class MemberErasedError extends MergeMembersConflictError {
  constructor(
    readonly memberId: string,
    readonly erasedAt: string,
  ) {
    super(
      `member ${memberId} was erased on ${erasedAt}; erasure is permanent`,
      'This member cannot be changed after erasure. Choose an active member; retrying this write will not restore erased data.',
      { erasedMemberId: memberId, erasedAt },
    );
    this.name = 'MemberErasedError';
  }
}

/**
 * A rule whose trigger is not one (ADR 0036, decision 9): a segment rule with
 * no segment, a segment named on a source rule, both kinds of event type at
 * once, or a source clause (a channel, a repository) on a rule that watches a
 * segment and has no activity to narrow.
 */
export class RoutingTriggerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutingTriggerError';
  }
}

export class OrganisationNotFoundError extends Error {
  constructor(readonly organisation: string) {
    super(`no organisation ${organisation} in this workspace`);
    this.name = 'OrganisationNotFoundError';
  }
}

export class PresenceError extends Error {
  constructor(
    readonly code: 'USAGE' | 'NOT_FOUND' | 'CONFLICT' | 'CONNECTOR',
    message: string,
  ) {
    super(message);
  }
}

export class MemberNotFoundError extends Error {
  constructor(readonly memberId: string) {
    super(`no member ${memberId} in this workspace`);
    this.name = 'MemberNotFoundError';
  }
}

/**
 * A cursor this API did not mint. It extends `TypeError` for callers that
 * catch invalid inputs by that type, and it is a named class so
 * `classifyError` can call it what it is: the caller's mistake (`USAGE`, 400),
 * not an internal one. A forged cursor is the first thing a stranger tries, and
 * a 500 with a stack in the log is the wrong answer to it.
 */
export class InvalidCursorError extends TypeError {
  constructor(
    readonly cursor: string,
    message = 'that is not a cursor from this API',
  ) {
    super(message);
    this.name = 'InvalidCursorError';
  }
}

export class ReviewItemNotFoundError extends Error {
  constructor(readonly reviewItemId: string) {
    super(`no review item ${reviewItemId} in this workspace`);
    this.name = 'ReviewItemNotFoundError';
  }
}

/** The item is already settled the other way, or the pair cannot take this decision. */
export class ReviewDecisionConflictError extends Error {
  constructor(
    readonly reviewItemId: string,
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'ReviewDecisionConflictError';
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class RoutingRuleNotFoundError extends Error {
  constructor(readonly rule: string) {
    super(`no routing rule ${rule} in this workspace`);
    this.name = 'RoutingRuleNotFoundError';
  }
}

export class DeliveryNotFoundError extends Error {
  constructor(readonly deliveryId: string) {
    super(`no delivery ${deliveryId} in this workspace`);
    this.name = 'DeliveryNotFoundError';
  }
}

/**
 * The destination cannot post. Names the scope and the step that fixes it,
 * because "missing_scope" on its own sends somebody to a search engine.
 */
export class RoutingScopeError extends Error {
  constructor(
    readonly connectionId: string,
    readonly scope: string,
    readonly detail: string,
  ) {
    super(
      `connection ${connectionId} cannot post to Slack: ${detail}. ` +
        `Add the \`${scope}\` bot scope in the app's "OAuth & Permissions" page ` +
        'and reinstall the app to the workspace. ' +
        `Store its new bot token (update_connection credentials.token; CLI: \`ocmgr connection update ${connectionId} --secret-file <file>\`), then run \`ocmgr connection verify ${connectionId}\` ` +
        'to confirm. To save the rule in the meantime, create it switched off (`--disabled`, or enabled: false).',
    );
    this.name = 'RoutingScopeError';
  }
}

/**
 * The destination has no bot token at all, so there is no scope to name: the
 * fix is connecting the app or storing its token, and a rule can be saved
 * switched off until then.
 */
export class RoutingTokenMissingError extends Error {
  constructor(readonly connectionId: string) {
    super(
      `connection ${connectionId} has no Slack bot token stored, so a live rule cannot post through it. ` +
        `Connect the Slack app (connect_connection; CLI: \`ocmgr connection connect ${connectionId}\`) ` +
        `or store its xoxb- bot token (update_connection credentials.token; CLI: \`ocmgr connection update ${connectionId} --secret-file <file>\`), ` +
        'then run verify_connection. ' +
        'To save the rule now, create it switched off (`--disabled`, or enabled: false) and enable it once verify passes.',
    );
    this.name = 'RoutingTokenMissingError';
  }
}

/**
 * A rule, or a test, pointed at somebody who is not the customer's own staff.
 *
 * The product decision this enforces, and the reason it is an error rather than
 * a warning: **routing DMs reach your team, never the community.** A card in
 * `#community` is a room the customer's colleagues chose to be in. A direct
 * message is a notification on a stranger's phone, from an app they never
 * installed, about themselves — and the person it is about had no say in it.
 * Outreach is a stated non-goal (`https://ocmgr.com/docs/routing/rules`, "What this deliberately
 * does not do"), and the single most direct way to turn this product into an
 * outreach tool is a rule that DMs every new contributor.
 *
 * "Team" is the same definition every headline count on every screen uses
 * (`packages/engine/src/team.ts`): a *verified* email on one of the
 * workspace's `team_domains`, or the reserved `team` tag. The tag is what makes
 * this liveable — the founder on gmail and the contractor who has not linked an
 * address are both one `ocmgr tags add <member> team` away — and it is an
 * ordinary audited label rather than a second mechanism to learn.
 */
export class RoutingDestinationNotTeamError extends Error {
  constructor(
    readonly userId: string,
    /** Whether the graph has any Slack identity for this id on this connection. */
    readonly known: boolean,
  ) {
    super(
      known
        ? `This ${TEAMS_USER_ID.test(userId) ? 'Microsoft Teams' : 'Slack'} account is not on your team. Direct messages are for staff only. Check the team tag on the member’s profile or your verified team domains in Datum.`
        : 'This account is missing from the synced roster. Sync the connection and choose a staff member.',
    );
    this.name = 'RoutingDestinationNotTeamError';
  }
}

/**
 * A test message asked for again too soon. Carries the wait, because "try
 * later" without a number is a sentence that gets retried immediately.
 */
export class RoutingTestCooldownError extends Error {
  constructor(
    /** Retained for existing clients reading structured retry details. */
    readonly rule: string,
    readonly retryAfterSeconds: number,
    subject: 'test' | 'member' = 'test',
  ) {
    super(
      subject === 'member'
        ? `A card about this member was just shared. Wait ${retryAfterSeconds}s before sharing this member or their activity again, even to a different destination.`
        : `A test message was just sent. Try again in ${retryAfterSeconds}s.`,
    );
    this.name = 'RoutingTestCooldownError';
  }
}

/** A rule pointed at something that is not a Slack Web API connection. */
export class RoutingDestinationError extends Error {
  constructor(
    readonly connectionId: string,
    readonly detail: string,
  ) {
    super(`connection ${connectionId} cannot be a routing destination: ${detail}`);
    this.name = 'RoutingDestinationError';
  }
}

// ---------------------------------------------------------------------------
// One person's card, on demand
// ---------------------------------------------------------------------------

export class MemberCardDestinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemberCardDestinationError';
  }
  get hint(): string {
    return 'Give exactly one of channel_id, user_id or user_email; list_discovered_targets lists both, with the ids a rule stores.';
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** A `contact.segments` condition that would make a segment contain itself. */
export class SegmentCycleError extends SegmentFilterError {
  constructor(
    readonly chain: string[],
    path = 'contact.segments',
  ) {
    super([
      {
        path,
        message: `a segment cannot depend on itself: ${chain.join(' → ')}. Point the filter at the members instead, or add them explicitly.`,
      },
    ]);
    this.name = 'SegmentCycleError';
  }
}

export class SinkNotFoundError extends Error {
  constructor(readonly sink: string) {
    super(`no sink \`${sink}\` in this workspace`);
    this.name = 'SinkNotFoundError';
  }
}

export class SinkDeliveryNotFoundError extends Error {
  constructor(readonly delivery: string) {
    super(`no sink delivery \`${delivery}\` in this workspace`);
    this.name = 'SinkDeliveryNotFoundError';
  }
}

/** The connection, or the segment, a sink names is no longer in this workspace. */
export class SinkConnectionError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
    readonly code: 'USAGE' | 'NOT_FOUND' = 'USAGE',
  ) {
    super(message);
    this.name = 'SinkConnectionError';
  }
}

/**
 * A topic that is not a topic, or a field the mapping does not write.
 *
 * Typed because `classifyError` would treat a bare `Error` as `INTERNAL`,
 * while these are names somebody typed and the message says which names exist.
 */
export class SinkTopicError extends Error {
  constructor(
    readonly topic: string,
    subject: SinkSubjectKind = 'member',
  ) {
    super(
      subject === 'organisation'
        ? `\`${topic}\` is not a topic an organisation sink may subscribe to. It writes state ` +
            `about a derived company: ${SINK_ORGANISATION_TOPICS.join(', ')}`
        : `\`${topic}\` is not a topic a sink may subscribe to. A sink writes state about a ` +
            `person: ${SINK_TOPICS.join(', ')}`,
    );
    this.name = 'SinkTopicError';
  }
}

export class SinkFieldError extends Error {
  constructor(
    readonly field: string,
    mapping: string,
    declared: readonly string[],
  ) {
    super(
      `\`${field}\` is not a property the \`${mapping}\` mapping writes: ${declared.join(', ')}`,
    );
    this.name = 'SinkFieldError';
  }
}

/** Enabling or testing a sink whose key property nobody has proved exists. */
export class SinkNotVerifiedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SinkNotVerifiedError';
  }
}

export class SinkTestCooldownError extends Error {
  constructor(readonly seconds: number) {
    super(
      `this sink was tested less than ${seconds} seconds ago. A test writes a real record into ` +
        'somebody’s CRM; wait, or run a backfill if you meant to send everybody.',
    );
    this.name = 'SinkTestCooldownError';
  }
}

/** A card about the same organisation inside a minute, wherever it was going. */
export class OrganisationCardCooldownError extends Error {
  constructor(
    readonly organisationId: string,
    name: string,
    readonly retryAfterSeconds: number,
  ) {
    super(
      `A card about ${name} was sent less than a minute ago; send it again in ${retryAfterSeconds}s. ` +
        'Each card posts a real message, so the limit is one per organisation, whatever the destination.',
    );
    this.name = 'OrganisationCardCooldownError';
  }
}

/** The same member (or organisation) sent to the same agent again inside a minute. */
export class AgentSendCooldownError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    readonly subject: 'member' | 'organisation' = 'member',
  ) {
    super(
      `this ${subject} was sent to this agent less than a minute ago; send again in ${retryAfterSeconds}s. ` +
        `Each send starts a real agent run, so the limit is per ${subject} and agent rather than per caller.`,
    );
    this.name = 'AgentSendCooldownError';
  }
}

export class InvalidTeamDomainError extends TypeError {
  constructor(readonly value: string) {
    super(`"${value}" is not a domain — write it as acme.io, not @acme.io or an address`);
    this.name = 'InvalidTeamDomainError';
  }
}

export class BulkUndoTooLargeError extends Error {
  constructor(
    readonly selected: number,
    readonly limit: number = MAX_BULK_UNDO,
  ) {
    super(`that filter selects ${selected} merges, and one call may undo ${limit}`);
    this.name = 'BulkUndoTooLargeError';
  }
  get hint(): string {
    return 'Narrow the window (`since`/`until`), the connection or the confidence ceiling and run it again; each run is its own undoable group.';
  }
}

export class AuditGroupNotFoundError extends Error {
  constructor(readonly groupId: string) {
    super(`no action ${groupId} in this workspace`);
    this.name = 'AuditGroupNotFoundError';
  }
  get hint(): string {
    return 'A group id is the `group_id` a bulk undo returned; `ocmgr audit list` shows it on every row of the action.';
  }
}

// ---------------------------------------------------------------------------
// Undoing a merge
// ---------------------------------------------------------------------------

export class LinkNotFoundError extends Error {
  constructor(readonly linkId: string) {
    super(`no link ${linkId} in this workspace`);
    this.name = 'LinkNotFoundError';
  }
}

export class IdentityNotFoundError extends Error {
  constructor(readonly identityId: string) {
    super(`no identity ${identityId} in this workspace`);
    this.name = 'IdentityNotFoundError';
  }
}

/**
 * A pinned link, and a caller who may not remove one.
 *
 * A pin is the record of a person having said "these two *are* the same", and
 * the database only defends it against `system` and `import` actors — every
 * REST call is an `api` actor and every terminal is an `operator` one, so without
 * this any key with `write` could undo a decision a person made. Removing one
 * is deliberately harder than removing an ordinary merge: an admin key (or
 * `--force` at a terminal), and a reason, because the pin already carries one.
 */
export class PinnedLinkError extends Error {
  constructor(
    readonly linkId: string,
    readonly why: 'not-permitted' | 'no-reason',
  ) {
    super(
      why === 'no-reason'
        ? `link ${linkId} is pinned; removing it needs a reason`
        : `link ${linkId} is pinned and this caller may not remove it`,
    );
    this.name = 'PinnedLinkError';
  }
  get hint(): string {
    return this.why === 'no-reason'
      ? 'Say why the pin is wrong: pass `reason`, or `--reason` at a terminal.'
      : 'A pinned merge is a person’s decision. Remove it with an admin key and a reason, or `ocmgr merge undo --force --reason "…"`.';
  }
}

export class MigrationStateError extends Error {
  constructor(
    readonly code: 'USAGE' | 'NOT_FOUND' | 'CONFLICT',
    message: string,
  ) {
    super(message);
    this.name = 'MigrationStateError';
  }
}

const MIGRATION_SOURCE_PROBLEMS = {
  auth: 'Common Room did not accept the stored sign-in.',
  permission: 'This Common Room account may not read that data.',
  rate_limit: 'Common Room asked Datum to slow down.',
  network: 'Common Room could not be reached or did not answer.',
  contract: 'The Common Room data was not in the form Datum expects.',
  workspace: 'That is not the Common Room workspace this connection is for.',
} as const;

export class MigrationSourceError extends Error {
  constructor(
    readonly kind: keyof typeof MIGRATION_SOURCE_PROBLEMS,
    readonly retryAfterSeconds = 0,
    /** Our own sentence about what was wrong, in place of the general one. */
    problem?: string,
  ) {
    // Never include provider bodies, URLs, tokens or arbitrary source text in errors.
    super(problem ?? MIGRATION_SOURCE_PROBLEMS[kind]);
    this.name = 'MigrationSourceError';
  }
}

/** The source named another workspace, rather than failing to name one. */
export class OtherSourceWorkspaceError extends MigrationSourceError {
  constructor() {
    super('workspace');
  }
}

export class NoteAccessError extends Error {
  constructor() {
    super(
      'Only the original author can edit or delete this note. For an API-written note, use the same API key.',
    );
    this.name = 'NoteAccessError';
  }
}

/**
 * What a log line or a job receipt may say about a failure it cannot trust.
 *
 * A driver error's message carries the failed SQL and every bound parameter;
 * a provider's may carry a credential or source content. Neither can be
 * redacted from inside one string, so the message is kept only when it is
 * ours — the classification says so — and everything else is structure: the
 * class, the classification, the SQLSTATE or system error code, and the stack
 * frames with the message lines removed. Enough to find the bug, nothing a
 * reader of the log should not see.
 */
export interface FailureSummary {
  error_class: string;
  code: ErrorCode;
  kind: ErrorKind;
  /** Ours to show, or a generic sentence for the classification. */
  message: string;
  pg_code?: string;
  sys_code?: string;
  frames?: string[];
  cause?: { error_class: string; frames?: string[] };
  provider_status?: number;
  piece?: ReturnType<typeof pieceFailureDetails>;
}

/** A queue may retain the thrown error. Keep diagnostics, never the original cause. */
export class BackfillJobError extends Error {
  readonly summary: FailureSummary;
  readonly permanent: boolean;
  constructor(error: unknown, options?: { permanent?: boolean }) {
    const summary = failureSummary(error);
    super(safeFailureReason(error));
    this.name = 'BackfillJobError';
    this.summary = summary;
    this.permanent = options?.permanent === true || isPermanentJobError(error);
  }
}

/** Preserve typed refusals across the sanitized queued-backfill boundary. */
export function isPermanentJobError(error: unknown): boolean {
  if (error instanceof BackfillJobError) return error.permanent;
  const cause = error instanceof ConnectorError ? error.cause : error;
  return cause instanceof IngestValidationError || cause instanceof MemberErasedError;
}

const GENERIC_FAILURE: Partial<Record<ErrorCode, string>> = {
  INTERNAL: 'Unexpected failure; see the error class, codes and frames.',
  DATABASE: 'The database request failed.',
  CONNECTOR: 'The source refused or failed; check the connection and retry.',
};

function failureFrames(err: Error): string[] | undefined {
  if (typeof err.stack !== 'string') return undefined;
  // Remove the entire header first, including message lines forged as frames.
  const header = `${err.name}: ${err.message}`;
  const stack = err.stack.startsWith(header) ? err.stack.slice(header.length) : '';
  const frames = stack
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 8)
    .map((line) => line.trim());
  return frames.length ? frames : undefined;
}

export function failureSummary(err: unknown): FailureSummary {
  if (err instanceof BackfillJobError) return err.summary;
  const classified = classifyError(err);
  const pg = pgError(err);
  const sys =
    typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  const summary: FailureSummary = {
    error_class: err instanceof Error ? err.constructor.name : typeof err,
    code: classified.code,
    kind: classified.kind,
    message:
      pg?.code === '23505'
        ? 'A unique value already exists.'
        : (GENERIC_FAILURE[classified.code] ?? classified.message),
  };
  if (pg?.code !== undefined) summary.pg_code = pg.code;
  else if (sys !== undefined && /^E[A-Z0-9_]{2,30}$/.test(sys)) summary.sys_code = sys;
  const provider = providerFailure(err);
  if (provider.status !== undefined) summary.provider_status = provider.status;
  const piece = pieceFailureDetails(err);
  if (piece !== undefined) summary.piece = piece;
  if (err instanceof Error) {
    const frames = failureFrames(err);
    if (frames) summary.frames = frames;
    let cause = err;
    for (let depth = 0; cause.cause instanceof Error && depth < 8; depth++) cause = cause.cause;
    if (cause !== err) {
      const frames = failureFrames(cause);
      summary.cause = { error_class: cause.constructor.name, ...(frames ? { frames } : {}) };
    }
  }
  return summary;
}

/**
 * What a generic stored failure hides, for the log line beside it: enough to tell
 * a pool or lock timeout from a bad credential. Closed fields only, never a
 * message or frames, because provider exceptions may contain credentials.
 */
export function failureIdentity(err: unknown) {
  const { error_class, code, pg_code, sys_code, provider_status, cause, piece } =
    failureSummary(err);
  return {
    error_class,
    code,
    ...(pg_code === undefined ? {} : { pg_code }),
    ...(sys_code === undefined ? {} : { sys_code }),
    ...(provider_status === undefined ? {} : { provider_status }),
    ...(cause === undefined ? {} : { cause_class: cause.error_class }),
    ...(piece?.failure === undefined ? {} : { piece_failure: piece.failure }),
  };
}

/**
 * A delivery refusal OCMGR wrote itself — no tenant runner, no `im:write` —
 * rather than one it relayed from a provider. It is a `MessageDeliveryError`
 * so delivery treats it the same way, and its words are ours, so a stored
 * reason keeps them.
 */
export class LocalDeliveryError extends MessageDeliveryError {
  constructor(code: string, message: string, retryable: boolean) {
    super(code, message, retryable);
    this.name = 'LocalDeliveryError';
  }
}

/**
 * A failure reason that may be stored on a row or returned to a caller, for a
 * failure that may have come from a provider.
 *
 * A provider's code and HTTP status survive in their closed shapes, and so do
 * the scopes Slack says a call `needs`, because "missing_scope (needs
 * chat:write)" is the whole of what an operator must fix. The provider's own
 * words do not: they can echo a token, a URL or a person's data. Anything
 * else is summarised as `failureSummary` would log it, with its SQLSTATE or
 * system code.
 */
export function safeFailureReason(err: unknown): string {
  if (err instanceof BackfillJobError) return err.message;
  const cause = err instanceof ConnectorError ? err.cause : err;
  if (cause instanceof ConnectorSetupError && cause.message.startsWith('No file or folder at '))
    return MISSING_IMPORT_FILE;
  const summary = failureSummary(err);
  // A refusal OCMGR wrote keeps its words; `failureSummary` already decided.
  if (!(summary.code in GENERIC_FAILURE)) return summary.message;
  if (err instanceof LocalDeliveryError) return `${err.code}: ${err.message}`;
  if (summary.piece) {
    const p = summary.piece;
    return `Piece ${p.stage ?? 'read'} failed${p.status ? ` (HTTP ${p.status})` : ''}${
      p.reasons?.length ? `: ${p.reasons.join(', ')}` : p.failure ? `: ${p.failure}` : ''
    }. Verify the connection and retry the import.`;
  }
  const { providerCode, status } = providerFailure(err);
  const delivery = err instanceof MessageDeliveryError ? err : undefined;
  if (delivery !== undefined || providerCode !== undefined || status !== undefined) {
    const code =
      delivery !== undefined
        ? PROVIDER_CODE.test(delivery.code)
          ? delivery.code
          : 'provider_error'
        : (providerCode ?? `http_${status}`);
    const needs =
      err instanceof Error
        ? /\(needs ([a-z][a-z0-9:._-]*(?:,[a-z][a-z0-9:._-]*){0,20})[,)]/.exec(err.message)?.[1]
        : undefined;
    const what =
      delivery?.retryable === false
        ? 'the provider refused the request'
        : 'the provider request failed';
    const http = status !== undefined && code !== `http_${status}` ? ` (HTTP ${status})` : '';
    return `${code}: ${what}${http}${needs !== undefined ? ` (needs ${needs})` : ''}`;
  }
  const code = summary.pg_code ?? summary.sys_code;
  const message =
    summary.code === 'INTERNAL'
      ? `Unexpected failure (${summary.error_class}); see the server log.`
      : summary.message;
  return code !== undefined ? `${message} (${code})` : message;
}

export class OrganisationSetNotFoundError extends Error {
  constructor(readonly id: string) {
    super(`Organisation set ${id} not found in this workspace.`);
    this.name = 'OrganisationSetNotFoundError';
  }
}

/** Local setup refusal, safe to show on verify/discover without provider diagnostics. */
export class MissingConnectionInputsError extends RequestRefusedError {
  constructor(readonly missing: string[]) {
    super(
      'USAGE',
      `Missing connection inputs: ${missing.join(', ')}.`,
      'Use update_connection credentials for secrets and config for settings, then verify_connection. Use connect_connection for authorization.',
    );
    this.name = 'MissingConnectionInputsError';
  }
}
