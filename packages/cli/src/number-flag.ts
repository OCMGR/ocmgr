import { CliError } from './cli-error.js';

/** Postgres' `integer`: a larger count reaches a query and fails there as a database error. */
const MAX = 2_147_483_647;

/** A count from a flag, or `undefined` when the flag was not given. */
export function positiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0)
    throw new CliError('USAGE', `${flag} must be a positive integer`);
  return bounded(n, flag);
}

/** An offset from a flag, or `fallback` when the flag was not given. */
export function nonNegativeInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0)
    throw new CliError('USAGE', `${flag} must be a non-negative integer`);
  return bounded(n, flag);
}

function bounded(n: number, flag: string): number {
  if (n > MAX) throw new CliError('USAGE', `${flag} must be at most ${MAX}`);
  return n;
}
