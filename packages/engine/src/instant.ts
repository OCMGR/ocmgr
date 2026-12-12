import { filterInstant, postgresMicrosecondBound } from '@ocmgr/core';
import { InvalidInstantError } from './errors.js';

/**
 * The instant `value` names, or `InvalidInstantError` naming the field.
 *
 * Read as a filter's `before` / `after` is (`filterInstant`): a value with no
 * zone is UTC whatever zone this process runs in, and a day that does not
 * exist is refused. `new Date(value)` would read a zone-less value in the
 * process's zone, making `--since 2026-06-01T09:00` depend on the CLI host's
 * time zone.
 */
function readInstant(field: string, value: string) {
  const read = filterInstant(value);
  if (read === undefined) throw new InvalidInstantError(field, value);
  return read;
}

export function parseInstant(field: string, value: string): Date {
  return readInstant(field, value).at;
}

/** Inclusive PostgreSQL bounds. A finer cutoff falls between two representable microseconds. */
export function parseInstantBound(
  bound: 'since' | 'until',
  value: string,
  field: string = bound,
): string {
  return postgresMicrosecondBound(
    readInstant(field, value).text,
    bound === 'since' ? 'ceil' : 'floor',
  );
}

export { InvalidInstantError } from './errors.js';
