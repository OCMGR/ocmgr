import { z } from 'zod';
import { RequestRefusedError } from './request-refused.js';

export type Expected = Record<string, unknown>;

export function assertComparableConfig(value: unknown, secretNames?: ReadonlySet<string>): void {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    for (const [key, v] of Object.entries(item)) {
      if (
        secretNames?.has(key) ||
        // The catalogue stores a column name here, never the click token itself.
        (key !== 'click_token_from' &&
          /secret|password|token|credential|authorization|api[_-]?key|private[_-]?key|custom_headers/i.test(
            key,
          ))
      )
        throw new RequestRefusedError('FORBIDDEN', 'Cannot compare sensitive configuration.');
      pending.push(v);
    }
  }
}

// The MCP input hints clone Zod schemas and preserve their metadata. A
// symbol survives those clones without becoming part of the JSON contract.
const conditionalEdit = Symbol('conditional edit');

export function isExpectedFields(field: unknown): boolean {
  return field instanceof z.ZodType && Object.hasOwn(field.meta() ?? {}, conditionalEdit);
}

/** Select only readable, editable fields. A top-level default must never
 * manufacture a precondition. Defaults inside a supplied field still apply. */
export function expectedFields<S extends z.ZodRawShape, K extends keyof S & string>(
  shape: S,
  ...keys: K[]
) {
  const fields = {} as Record<K, z.ZodOptional<z.ZodNullable<z.ZodType>>>;
  for (const key of keys) {
    const field = shape[key] as z.ZodType;
    fields[key] = (field instanceof z.ZodDefault ? (field.removeDefault() as z.ZodType) : field)
      .meta({ description: undefined })
      .nullable()
      .optional();
  }
  const schema = z
    .strictObject(fields)
    .refine((value) => Object.keys(value).length > 0)
    .meta({ minProperties: 1 });
  // Never forward a nested validator's message, unknown key or input to a caller.
  return z
    .preprocess((raw, ctx) => {
      if (!schema.safeParse(raw).success) {
        ctx.addIssue({
          code: 'custom',
          message: 'Supply a non-empty expected object with valid readable fields.',
        });
        return z.NEVER;
      }
      return raw;
    }, schema)
    .optional()
    .meta({
      [conditionalEdit]: true,
      description: 'Compare only these fields before writing. A stale value returns CONFLICT.',
    });
}

export class ExpectedConflictError extends RequestRefusedError {
  constructor(fields: string[]) {
    super('CONFLICT', `Changed fields: ${fields.sort().join(', ')}.`);
    this.name = 'ExpectedConflictError';
  }
}

function canonical(value: unknown, path: string, sets: readonly string[]): string {
  if (Array.isArray(value)) {
    const items = value.map((item) => canonical(item, `${path}[]`, sets));
    return (
      '[' +
      (sets.some(
        (pattern) =>
          pattern === path ||
          (pattern.endsWith('.*') &&
            path.slice(0, path.lastIndexOf('.') + 1) === pattern.slice(0, -1)),
      )
        ? [...new Set(items)].sort()
        : items
      ).join(',') +
      ']'
    );
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return (
      '{' +
      entries
        .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, `${path}.${k}`, sets)}`)
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value ?? null);
}

/** Call after authorization and the writer's lock, before any mutation.
 * Report only schema field names, never user-controlled map keys. */
export function checkExpected(
  expected: Expected | undefined,
  current: object,
  sets: readonly string[] = [],
  normalize?: (key: string, value: unknown) => unknown,
) {
  if (!expected) return;
  const fields = Object.keys(expected).filter((key) => {
    const encode = (value: unknown) =>
      // A blank text box represents both an unset field and an empty string.
      // Nested JSON keeps its own distinctions.
      canonical(value === '' ? null : normalize ? normalize(key, value) : value, key, sets);
    return encode(expected[key]) !== encode((current as Expected)[key]);
  });
  if (fields.length) throw new ExpectedConflictError(fields);
}
