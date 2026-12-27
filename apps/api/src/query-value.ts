import { badRequest } from './errors.js';

export type QueryValues = Readonly<Record<string, string[]>>;

/** Number() alone treats whitespace as zero and accepts non-decimal literals. */
export function decimalQueryValue(raw: string): number | undefined {
  const text = raw.trim();
  const match = /^[+-]?(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match?.[1]) return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  // A fraction can round to a whole number (including zero) before the
  // integer check. Look for nonzero digits beyond the shifted decimal point.
  if (Number.isInteger(value)) {
    const [whole, fraction = ''] = match[1].split('.');
    const places = fraction.length - Number(match[2] ?? 0);
    if (places > 0 && /[1-9]/.test((whole + fraction).slice(-places))) return undefined;
  }
  return value;
}

/** Hono's query(name) silently chooses the first value. A later value can
 * change the intended selection, including which records are exported. */
export function singleQueryValue(
  name: string,
  values: readonly string[] | undefined,
  invalid: (message: string) => Error = badRequest,
): string | undefined {
  const first = values?.[0];
  if (values?.some((value) => value !== first))
    throw invalid(`Conflicting values for ${name}. Supply a single value.`);
  return first;
}
