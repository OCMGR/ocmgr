/**
 * Ordering helpers. Everything in core sorts with `compareStrings`, a plain UTF-16
 * code-unit comparison, rather than `String.prototype.localeCompare`: the latter
 * consults the host's ICU locale data, so two machines (or two Node builds) can
 * order the same ids differently. Canonical output must not depend on where it
 * was computed.
 */

/** Code-unit string ordering: negative when `a < b`, positive when `a > b`, else 0. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Chronological ordering for two timestamps.
 *
 * String ordering is chronological only while every producer writes the same
 * shape. A CSV import carries whatever the customer's export wrote, so
 * `2026-03-01T09:00:00+05:00` would sort *after* `2026-03-01T05:00:00Z`
 * although it is an hour earlier, and `...T00:00:00Z` and
 * `...T00:00:00.000Z` would read as different instants. Parse both and compare
 * the instants.
 *
 * A value that is not a date (empty or malformed) sorts before every instant,
 * as the oldest thing there is, and among themselves such values are in
 * code-unit order. Falling back to code-unit order whenever *either* side
 * fails to parse would not give a total order: `09:00+05:00` <
 * `05:00Z` by instant, `05:00Z` < `07:00 garbage` and `07:00 garbage` <
 * `09:00+05:00` by string — a cycle, and a sort over it has no answer.
 */
export function compareInstants(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  const na = Number.isNaN(ta);
  const nb = Number.isNaN(tb);
  if (na && nb) return compareStrings(a, b);
  if (na) return -1;
  if (nb) return 1;
  return ta < tb ? -1 : ta > tb ? 1 : 0;
}

/** `compareStrings` lifted to arrays compared element-wise (shorter prefix first). */
export function compareStringArrays(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const c = compareStrings(a[i] as string, b[i] as string);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}
