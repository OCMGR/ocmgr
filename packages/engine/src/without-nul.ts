/**
 * The code points Postgres text and jsonb cannot hold: NUL, and a surrogate
 * that is not half of a pair, which is what an emoji becomes when a source
 * cuts a string through the middle of it.
 */
const NUL = String.fromCharCode(0);
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, 'g');
export const unstorableText = (value: string): boolean =>
  value.includes(NUL) || LONE_SURROGATE.test(value);
/** Text jsonb and a text column can hold: NUL removed, a lone surrogate as U+FFFD. */
export const storableText = (value: string): string =>
  value.replaceAll(NUL, '').replace(LONE_SURROGATES, '\ufffd');

/**
 * Every string in a value made storable. One NUL or lone surrogate anywhere in
 * a source's record (a name, a title, a payload field) would fail the whole
 * ingest page on every retry. Neither carries anything, so they are dealt with
 * here, once, before anything is normalised or stored.
 */
export function withoutNul<T>(value: T): T {
  if (typeof value === 'string') return (unstorableText(value) ? storableText(value) : value) as T;
  if (Array.isArray(value)) return value.map((v) => withoutNul(v)) as T;
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[withoutNul(k)] = withoutNul(v);
    return out as T;
  }
  return value;
}
