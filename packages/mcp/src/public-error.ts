import { ConnectorCheckpointError, ConnectorSetupError } from '@ocmgr/core';
import {
  type ClassifiedError,
  ConnectorError,
  classifyError,
  connectorDetails,
  PartialRecipientMintError,
  uniqueViolation,
} from '@ocmgr/engine';
import { ToolAccessError, ToolLimitError } from './context.js';
import { guidanceText } from './guidance.js';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** `name`, `workspace_id, slug`, `lower(name)`: identifiers and an index expression's parentheses. */
const COLUMN_LIST =
  /^[a-z_][a-z0-9_]*(?:\(\s*[a-z_][a-z0-9_]*\s*\))?(?:, [a-z_][a-z0-9_]*(?:\(\s*[a-z_][a-z0-9_]*\s*\))?)*$/;

const identifier = (value: string | undefined): string | undefined =>
  value !== undefined && IDENTIFIER.test(value) ? value : undefined;

export type PublicError = Omit<ClassifiedError, 'code'> & {
  code: ClassifiedError['code'] | ToolLimitError['code'];
};

/**
 * The columns a unique violation collided on, without `workspace_id` and with
 * an index expression's function peeled off (`lower(name)` is `name`).
 *
 * Postgres leaves the key out of `detail` on a table under row-level security
 * — every tenant table here — so the constraint name, which is schema, is read
 * instead: `tags_workspace_name_key` on `tags` is `name`.
 */
function collidingColumns(
  detail: string | undefined,
  table: string | undefined,
  constraint: string | undefined,
): string | undefined {
  let columns: string[] | undefined;
  if (detail !== undefined && COLUMN_LIST.test(detail))
    columns = detail
      .split(',')
      .map((column) =>
        column.trim().replace(/^[a-z_][a-z0-9_]*\(\s*([a-z_][a-z0-9_]*)\s*\)$/, '$1'),
      );
  else if (constraint !== undefined) {
    let rest = constraint;
    if (table !== undefined && rest.startsWith(`${table}_`)) rest = rest.slice(table.length + 1);
    rest = rest.replace(/_(key|idx|index|unique|uniq|ukey)$/, '').replace(/^workspace(_id)?_/, '');
    if (rest !== '' && rest !== constraint) columns = [rest];
  }
  const named = columns?.filter((column) => column !== 'workspace_id' && column !== '');
  return named !== undefined && named.length > 0 ? named.join(', ') : undefined;
}

/** Remote callers receive actionable domain errors, never raw driver diagnostics. */
function classifyPublicError(error: unknown): PublicError {
  // The engine discarded the underlying diagnostics and kept the confirmed receipt.
  if (error instanceof PartialRecipientMintError) return classifyError(error);
  if (error instanceof ToolAccessError)
    return { kind: 'invalid_input', code: error.code, message: error.message };
  if (error instanceof ToolLimitError)
    return { kind: 'invalid_input', code: error.code, message: error.message };
  // This wrapper deliberately includes the provider's original message for
  // local diagnostics; unlike domain errors, its text is not ours to trust.
  // The provider's code and HTTP status survive: both are read
  // in closed shapes, so `missing_scope` or `401` tells an operator the token
  // was refused without any of the provider's own words coming along.
  if (
    error instanceof ConnectorError &&
    !(error.cause instanceof ConnectorCheckpointError) &&
    !(error.cause instanceof ConnectorSetupError)
  ) {
    const details = connectorDetails(error);
    const reason = [
      details.providerCode,
      details.status !== undefined ? `HTTP ${details.status}` : undefined,
    ].filter((part) => part !== undefined);
    return {
      kind: 'connector_failed',
      code: 'CONNECTOR',
      message: `${error.connectorName} ${error.stage} failed${reason.length > 0 ? ` (${reason.join(', ')})` : ''}. Check the connection and retry.`,
      details,
    };
  }
  const classified = classifyError(error);
  // Drizzle embeds SQL and every bound parameter in Error.message. Even a
  // constraint failure can expose values fetched internally, not supplied by
  // this caller. Keep the full classifier for local CLI diagnostics only.
  // What collided is named by table and column, which are schema, never by
  // the value, which is data.
  const conflict = uniqueViolation(error);
  if (conflict !== undefined) {
    const table = identifier(conflict.table);
    const constraint = identifier(conflict.constraint);
    const columns = collidingColumns(conflict.columns, table, constraint);
    const what = columns ? `That ${columns}` : 'That value';
    return {
      kind: 'unique_violation',
      code: 'CONFLICT',
      message: `${what} already exists${table ? ` in ${table}` : ''}. Choose a different one.`,
      ...(table || constraint || columns
        ? {
            details: {
              ...(table ? { table } : {}),
              ...(constraint ? { constraint } : {}),
              ...(columns ? { columns } : {}),
            },
          }
        : {}),
    };
  }
  if (classified.code === 'DATABASE') {
    // Only the wait survives: it is ours, a number, and what tells an HTTP
    // client how long to back off (`Retry-After`). The SQLSTATE stays local.
    const retryAfterSeconds = (classified.details as { retryAfterSeconds?: unknown } | undefined)
      ?.retryAfterSeconds;
    return {
      kind: classified.kind,
      code: 'DATABASE',
      message: 'The database request failed. Retry shortly or contact the instance operator.',
      ...(typeof retryAfterSeconds === 'number' ? { details: { retryAfterSeconds } } : {}),
    };
  }
  if (classified.code === 'INTERNAL')
    return {
      kind: 'internal',
      code: 'INTERNAL',
      message: 'The request could not be completed. Contact the instance operator.',
    };
  return classified;
}

// These messages quote names or ids. Only their separate hints contain guidance.
export function renderErrorMessage(result: PublicError, render: (text: string) => string): string {
  if (
    result.code === 'NOT_FOUND' ||
    result.kind === 'unique_violation' ||
    result.kind === 'organisation_card_cooldown' ||
    (result.code === 'CONFLICT' && result.kind === 'invalid_input' && result.hint !== undefined)
  )
    return result.message;
  return render(result.message);
}

/** Sanitize once, then render directly for the caller so command arguments survive. */
export function publicError(
  error: unknown,
  renderText: (text: string) => string = (text) => guidanceText(text, 'mcp'),
): PublicError {
  const result = classifyPublicError(error);
  return {
    ...result,
    message: renderErrorMessage(result, renderText),
    ...(result.hint === undefined ? {} : { hint: renderText(result.hint) }),
  };
}
