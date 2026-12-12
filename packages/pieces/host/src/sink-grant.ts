/**
 * Two questions `sink verify` asks of a CRM mapping before it says yes:
 * does the connection's grant hold the scopes a write needs, and does every
 * property a delivery writes exist on the far side with the type the mapping
 * creates it with? Both answers are named lists, so
 * the message can say exactly what to grant or create.
 */
import { jsonPointer, type SinkMapping, sinkWrittenProperties } from '@ocmgr/connector-catalogue';

/**
 * The scopes the mapping needs that the stored grant does not hold.
 *
 * `undefined` when the grant records no scope at all: nothing to compare, so
 * the far side's own refusal is the answer. A stored `scope` is space separated
 * (RFC 6749); a comma is tolerated because some providers send one.
 */
export function missingSinkScopes(
  mapping: SinkMapping,
  stored: Readonly<Record<string, string>> | undefined,
): string[] | undefined {
  const needed = mapping.sink.scopes ?? [];
  if (needed.length === 0) return [];
  const raw = stored?.scope;
  if (raw === undefined || raw.trim() === '') return undefined;
  const granted = new Set(raw.split(/[\s,]+/).filter(Boolean));
  return needed.filter((scope) => !granted.has(scope));
}

/** The type the mapping's own `key_property_create` declares for each property. */
export function declaredSinkPropertyTypes(mapping: SinkMapping): Map<string, string> {
  const out = new Map<string, string>();
  const key = mapping.sink.key_property;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    if (typeof row.name === 'string' && typeof row.type === 'string')
      out.set(row.name === '{key_property}' ? key : row.name, row.type);
    for (const item of Object.values(row)) walk(item);
  };
  walk(mapping.sink.key_property_create?.body);
  return out;
}

export interface SinkPropertyProblems {
  /** Properties a delivery writes that the far side does not have. */
  missing: string[];
  /** Properties that exist with another type than the one the mapping creates. */
  mistyped: { name: string; expected: string; found: string }[];
}

/**
 * Compare the far side's property list (the `properties_check` response) with
 * every property the mapping writes. Names are compared case-insensitively, as
 * HubSpot and Salesforce compare them.
 */
export function sinkPropertyProblems(
  mapping: SinkMapping,
  response: unknown,
): SinkPropertyProblems {
  const pointer = mapping.sink.properties_check?.records ?? '';
  const rows = jsonPointer(response, pointer);
  const found = new Map<string, string | undefined>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue;
    const { name, type } = row as { name?: unknown; type?: unknown };
    if (typeof name === 'string')
      found.set(name.toLowerCase(), typeof type === 'string' ? type : undefined);
  }
  const declared = declaredSinkPropertyTypes(mapping);
  const missing: string[] = [];
  const mistyped: SinkPropertyProblems['mistyped'] = [];
  for (const name of sinkWrittenProperties(mapping)) {
    const lower = name.toLowerCase();
    if (!found.has(lower)) {
      missing.push(name);
      continue;
    }
    const expected = declared.get(name);
    const actual = found.get(lower);
    if (expected !== undefined && actual !== undefined && actual !== expected)
      mistyped.push({ name, expected, found: actual });
  }
  return { missing, mistyped };
}

/** One sentence naming each problem, with the type each property should have. */
export function describeSinkPropertyProblems(
  mapping: SinkMapping,
  problems: SinkPropertyProblems,
): string {
  const declared = declaredSinkPropertyTypes(mapping);
  const parts: string[] = [];
  if (problems.missing.length > 0)
    parts.push(
      `missing on the far side: ${problems.missing
        .map((name) => (declared.has(name) ? `${name} (${declared.get(name)})` : name))
        .join(', ')}`,
    );
  if (problems.mistyped.length > 0)
    parts.push(
      `of the wrong type: ${problems.mistyped
        .map((p) => `${p.name} (is ${p.found}, must be ${p.expected})`)
        .join(', ')}`,
    );
  return parts.join('; ');
}
