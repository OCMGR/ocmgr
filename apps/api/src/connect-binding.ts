import { hashState } from '@ocmgr/connector-oauth';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

/** Hash JSON values independent of object key order, preserving array order.
 * Callers choose the bound fields: generic OAuth binds app credentials only,
 * while manifest creation binds the entire credential record.
 */
export function connectBinding(value: unknown): string {
  return hashState(JSON.stringify(canonical(value)));
}
