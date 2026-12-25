/**
 * Every failure leaves the process with a non-zero exit code and, under
 * `--json`, one `{error: {code, message, hint}}` object on stderr.
 *
 * *What* went wrong is `classifyError` in `@ocmgr/engine`, shared with the
 * REST API so the two surfaces cannot drift on the vocabulary. *What to do
 * about it* is this file, and it is written for someone at a terminal: the
 * hints name commands, which is why they do not live next to the classifier.
 */
import { SegmentFilterError } from '@ocmgr/core';
import {
  ConnectionScopeChangeError,
  classifyError,
  type ErrorKind,
  isConnectorConfigError,
} from '@ocmgr/engine';
import { JudgmentConfigError } from '@ocmgr/judgment';
import { McpConfigError, renderErrorMessage, ToolAccessError } from '@ocmgr/mcp';
import { ZodError } from 'zod';
import { CliError } from './cli-error.js';
import { cliText } from './cli-text.js';

export type { ErrorCode } from '@ocmgr/engine';
export { uniqueViolation } from '@ocmgr/engine';
export { CliError, EXIT_CODES } from './cli-error.js';

/** What to try next, at a terminal, for each thing that can go wrong. */
const HINTS: Partial<Record<ErrorKind, string>> = {
  invalid_input:
    'Check the arguments against the command’s `--help`; every problem names the field it is about.',
  member_not_found: 'Find members with `ocmgr members search`; check --workspace.',
  review_item_not_found: 'List the queue with `ocmgr review list --json`; check --workspace.',
  invalid_fragment_source:
    'Only a connector may claim a connector source; assert your own facts as `manual`.',
  connection_not_found: 'List connections with `ocmgr connection list`; check --workspace.',
  routing_rule_not_found:
    'List rules with `ocmgr routing rule list --json`; a rule is addressable by name or id.',
  sink_not_found: 'List sinks with `ocmgr sink list --json`; check --workspace.',
  sink_mapping_unknown: '`ocmgr sink create --help` lists the available --mapping values.',
  sink_test_cooldown:
    'A test writes a real record into a real CRM, so it is limited per sink. Wait, or run `ocmgr sink backfill` if you meant to send everybody.',
  chart_renderer_busy:
    'Both chart render slots are in use on this instance. Run the command again in a moment.',
  unique_violation: 'That value is already taken; use a different one.',
  database_unreachable: 'Check DATABASE_URL and that Postgres is reachable.',
  migrations_missing: 'Run `ocmgr migrate` first.',
};

/**
 * A `--filter` that is not a filter (ADR 0025).
 *
 * `classifyError` calls it `invalid_input`, which is the same kind a connector
 * config field gets — so the generic hint would send someone who mistypes a
 * filter to `ocmgr connection setup`, a command about source credentials. A filter
 * has its own two things to say: where the problem is, which every message
 * already carries as the path it is at, and what a filter may name, which is
 * one command away and deliberately a closed list.
 */
/**
 * A connection's `--config` that its connector's schema refused. The kind is
 * `invalid_input`, shared with every other refused argument, so this hint is
 * chosen by what refused it: sent to every invalid input, it would direct
 * `ocmgr reports run not-a-uuid` to a connector's setup.
 */
const CONNECTOR_CONFIG_HINT =
  'Check the connector setup descriptor (`ocmgr connection setup <kind>`) for the expected fields.';

const FILTER_HINT =
  'Every problem names its path in the filter first (`all[1].op: …`). ' +
  '`ocmgr segments fields --json` lists each field a filter may name and the operators it takes.';

/**
 * Filesystem errors about a path the caller named, and what each one means at
 * a terminal.
 *
 * `--file`, `--out`, `--manifest` and friends are read and written by the
 * command itself, so a path that does not exist, already exists or cannot be
 * opened arrives here as a bare Node error. The shared classifier has no
 * opinion on those and calls them `internal`, which would tell the caller that
 * `ocmgr export --out members.csv` run twice is a bug (exit 1). It is a call to
 * fix (exit 2), and the message already
 * names the path.
 */
const FS_HINTS: Record<string, string> = {
  ENOENT: 'Check the path: it, or the directory it is in, does not exist.',
  ENOTDIR: 'Check the path: part of it is a file where a directory was expected.',
  EISDIR: 'The path is a directory; name a file.',
  EEXIST:
    'The file already exists, and this command does not overwrite one. Choose another path, or move the old file out of the way.',
  EACCES: 'This process may not open that path; check its permissions and owner.',
  EPERM: 'This process may not open that path; check its permissions and owner.',
  EROFS: 'The path is on a read-only filesystem; choose a writable one.',
  ENAMETOOLONG: 'The path is too long.',
  ELOOP: 'The path loops through symbolic links.',
};

/**
 * The calls that open, read, list or place a file at a path somebody named.
 * Only these: `spawn pg_dump` fails ENOENT with a `path` too, and "check the
 * path" (exit 2, as though `--out` were mistyped) is the wrong thing to say
 * about a program that is not installed.
 */
const PATH_SYSCALLS = new Set([
  'open',
  'stat',
  'lstat',
  'mkdir',
  'rename',
  'scandir',
  'access',
  'realpath',
  'unlink',
  'copyfile',
]);

function filesystemError(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { code, syscall, path } = err as { code?: unknown; syscall?: unknown; path?: unknown };
  if (typeof code !== 'string' || typeof syscall !== 'string' || typeof path !== 'string')
    return undefined;
  if (!PATH_SYSCALLS.has(syscall)) return undefined;
  return FS_HINTS[code];
}

/**
 * A server that could not take its address. The port is somebody's to free or
 * change, so it is configuration (exit 2), not a bug in this command.
 */
const LISTEN_PROBLEMS: Record<string, { problem: string; hint: string }> = {
  EADDRINUSE: {
    problem: 'another program is already using it',
    hint: 'Stop the other program, or choose another port. `serve` takes --port; OCMGR_METRICS_PORT sets the metrics port.',
  },
  EACCES: {
    problem: 'this user may not open that port',
    hint: 'Choose a port above 1023, or run it behind a proxy.',
  },
  EADDRNOTAVAIL: {
    problem: 'this machine does not have that address',
    hint: 'Use an address of this machine, 127.0.0.1 for this machine alone, or 0.0.0.0 for every interface.',
  },
};

function listenError(err: unknown): CliError | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { code, syscall, address, port } = err as {
    code?: unknown;
    syscall?: unknown;
    address?: unknown;
    port?: unknown;
  };
  if (syscall !== 'listen' || typeof code !== 'string') return undefined;
  const found = LISTEN_PROBLEMS[code];
  if (found === undefined) return undefined;
  return new CliError(
    'CONFIG',
    `Could not listen on ${address ?? 'the address'}${port === undefined ? '' : ` port ${port}`}: ${found.problem}.`,
    found.hint,
  );
}

/** `spawn pg_dump ENOENT`: a program this command runs is not on PATH. */
function missingProgram(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { code, syscall, path } = err as { code?: unknown; syscall?: unknown; path?: unknown };
  return code === 'ENOENT' &&
    typeof syscall === 'string' &&
    syscall.startsWith('spawn') &&
    typeof path === 'string'
    ? path
    : undefined;
}

/**
 * An id argument Postgres could not cast to `uuid`: `ocmgr ingest not-an-id`,
 * `merge undo 42`, `sink show hubspot`.
 *
 * Over REST and MCP every id is `z.uuid()` before it reaches a query, so this
 * SQLSTATE arriving here is a terminal's typo. The shared classifier calls
 * every SQLSTATE `DATABASE`, which would say "check DATABASE_URL and that
 * Postgres is reachable" (exit 4) about a mistyped id — with drizzle's message:
 * `Failed query: …` with the SQL in it. `requireUuid` covers the commands that
 * check up front; this covers the rest.
 */
function uuidCastMessage(err: unknown): string | undefined {
  for (
    let e: unknown = err, depth = 0;
    typeof e === 'object' && e !== null && depth < 8;
    e = (e as { cause?: unknown }).cause, depth++
  ) {
    const { code, message, where } = e as { code?: unknown; message?: unknown; where?: unknown };
    /*
     * Only a value *bound* as a parameter, which is what an id argument is:
     * Postgres names the parameter in `where` ("unnamed portal parameter $1 =
     * …") when it cannot read one as a uuid. A cast of stored data — a text
     * column holding something that is not a uuid — has no such context, and
     * is not a typo the caller can fix; it stays DATABASE.
     */
    if (
      code === '22P02' &&
      typeof message === 'string' &&
      message.startsWith('invalid input syntax for type uuid') &&
      typeof where === 'string' &&
      /portal parameter \$\d+/.test(where)
    )
      return message;
  }
  return undefined;
}

/** Normalise anything thrown into a `CliError`. */
export function toCliError(err: unknown): CliError {
  if (err instanceof CliError)
    return new CliError(
      err.code,
      cliText(err.message),
      err.hint === undefined ? undefined : cliText(err.hint),
      err.details,
    );
  if (err instanceof ToolAccessError)
    return new CliError(
      err.code,
      cliText(err.message),
      err.code === 'NOT_FOUND'
        ? 'Use the matching list command to find the full id; for events, run `ocmgr events list`. Check --workspace.'
        : 'Check the credentials and permissions for this command.',
    );
  if (
    err instanceof ZodError &&
    err.issues.some((i) => ['scope_version', 'member_id'].includes(String(i.path[0])))
  ) {
    const message = err.issues
      .map((i) =>
        i.path[0] === 'scope_version'
          ? '--scope-version must be the 64-character scopeVersion returned by the erasure preview'
          : i.path[0] === 'member_id'
            ? i.message.includes('received undefined')
              ? 'member_id is missing'
              : 'member id must be the full UUID from `ocmgr members search`'
            : `${i.path.join('.')}: ${i.message}`,
      )
      .join('; ');
    return new CliError(
      'USAGE',
      message,
      err.issues.some((i) => i.path[0] === 'scope_version')
        ? 'Run `ocmgr members redact <memberId> --dry-run --json` to preview erasure, then pass its scopeVersion with --scope-version and --confirm.'
        : 'Run `ocmgr members search --json` to find the full member id; check the command’s --help.',
      err.issues,
    );
  }
  // The MCP server could not read its configuration out of the environment.
  // It stays here rather than in the shared classifier because the engine does
  // not — and should not — know that an MCP server exists.
  if (err instanceof McpConfigError) return new CliError('CONFIG', err.message, err.hint);
  // The instance judgment variables are wrong: the operator's to fix, and the
  // message and hint name the variable, never its value.
  if (err instanceof JudgmentConfigError) return new CliError('CONFIG', err.message, err.hint);
  const listening = listenError(err);
  if (listening !== undefined) return listening;
  const c = classifyError(err);
  const fsHint = c.code === 'INTERNAL' ? filesystemError(err) : undefined;
  if (fsHint !== undefined) return new CliError('USAGE', c.message, fsHint);
  const program = c.code === 'INTERNAL' ? missingProgram(err) : undefined;
  if (program !== undefined)
    return new CliError(
      'CONFIG',
      `${program} was not found: this command runs it, and it is not installed or not on PATH.`,
      `Install ${program} (the Postgres client tools, for pg_dump and pg_restore), or put it on PATH, then retry.`,
    );
  const uuidCast = c.code === 'DATABASE' ? uuidCastMessage(err) : undefined;
  if (uuidCast !== undefined) {
    return new CliError(
      'USAGE',
      `an id must be a uuid: ${uuidCast}`,
      'Ids are uuids; the matching `list` command prints them (`--json`).',
    );
  }
  const hint =
    c.hint ??
    (err instanceof SegmentFilterError
      ? FILTER_HINT
      : isConnectorConfigError(err) || err instanceof ConnectionScopeChangeError
        ? CONNECTOR_CONFIG_HINT
        : c.kind === 'connector_failed'
          ? `Check the connection's config and credentials (\`ocmgr connection verify <id>\`, \`ocmgr connection setup <kind>\`), then retry.`
          : HINTS[c.kind]);
  const parameter = /^Missing parameter (\d+)$/.exec(c.message);
  const terminalHint = parameter
    ? `Save the parameter with --params '{"${parameter[1]}":null}' on ocmgr reports create/update, or pass --param ${parameter[1]}=<value> to ocmgr reports run or ocmgr analytics query.`
    : hint?.includes('pinned: false')
      ? 'Run `ocmgr reports update <id> --unpin` on one of the six pinned reports, then pin this one.'
      : c.message.includes('untag_member')
        ? 'Run `ocmgr tags remove <memberId> team`, or `ocmgr workspace settings set --team-domains <domains>`.'
        : hint;
  return new CliError(
    c.code,
    renderErrorMessage(c, cliText),
    terminalHint === undefined ? undefined : cliText(terminalHint),
    c.details,
  );
}

/** Kept for the callers that only want to know a name collided. */
export type { UniqueViolation } from '@ocmgr/engine';

/** Left as a named export because commands throw it directly. */
export { classifyError };
