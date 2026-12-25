import { postgresMicrosecondBound, requestInstant } from '@ocmgr/core';
import { InvalidInstantError } from './errors.js';

/** Request bounds must name a year and default to UTC on every host. */
function readInstant(field: string, value: string) {
  const read = requestInstant(value);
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
