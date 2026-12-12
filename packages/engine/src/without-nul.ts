/**
 * Every string in a value with its NUL characters removed. Postgres text and
 * jsonb cannot hold U+0000, so one NUL anywhere in a source's record (a name,
 * a title, a payload field) would fail the whole ingest page on every retry.
 * A NUL carries nothing, so it is dropped here, once, before anything is
 * normalised or stored.
 */
export function withoutNul<T>(value: T): T {
  if (typeof value === 'string')
    return (value.includes('\u0000') ? value.replaceAll('\u0000', '') : value) as T;
  if (Array.isArray(value)) return value.map((v) => withoutNul(v)) as T;
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      out[withoutNul(k)] = withoutNul(v);
    return out as T;
  }
  return value;
}
