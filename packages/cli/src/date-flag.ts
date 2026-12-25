import { requestInstant } from '@ocmgr/core';
import { CliError } from './cli-error.js';

/** A date flag as the UTC timestamp the engine takes: a day, or any timestamp with a year. */
export function isoDate(raw: string, flag: string): string;
export function isoDate(raw: string | undefined, flag: string): string | undefined;
export function isoDate(raw: string | undefined, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  const instant = requestInstant(raw);
  if (!instant) {
    throw new CliError(
      'USAGE',
      `${flag} must be a date or timestamp, got ${raw}`,
      'Write the whole date, such as 2026-12-01 (midnight UTC) or 2026-12-01T09:00:00Z.',
    );
  }
  return instant.text;
}
