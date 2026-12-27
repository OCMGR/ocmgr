import { badRequest } from './errors.js';

/** Number() alone treats whitespace as zero and accepts non-decimal literals. */
export function decimalQueryValue(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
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
