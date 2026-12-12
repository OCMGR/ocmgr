/**
 * What a custom field's value must look like, by the field's `value_type`.
 *
 * Values travel as text on every surface, and the segment compiler reads an
 * `int` or `number` field with `^-?[0-9]+(\.[0-9]+)?$`, a `date` with a
 * `YYYY-MM-DD` prefix that Postgres can cast, and a `boolean` with a small word
 * list. A value outside those shapes could appear on the profile ("Seats twelve
 * int") yet be silently dropped by every numeric filter. A person's write
 * is checked against the same shapes here, once, and REST,
 * the CLI, MCP and the web editor all refuse it with the same sentence.
 *
 * Pushes and imports are source data and are not refused on this account: a
 * vendor's mistyped column is not a reason to drop a whole delivery.
 */
import { z } from 'zod';

const INT = /^-?[0-9]+$/;
const NUMBER = /^-?[0-9]+(\.[0-9]+)?$/;
const DATE_PREFIX = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/;
/** Every word the compiler reads as true, and their opposites. */
export const CUSTOM_BOOLEAN_WORDS = ['true', 'false', 't', 'f', '1', '0', 'yes', 'no'] as const;

function validDate(value: string): boolean {
  const m = DATE_PREFIX.exec(value);
  if (m === null) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  )
    return false;
  // A bare date, or a full instant JavaScript can read too.
  return value.length === 10 || !Number.isNaN(Date.parse(value));
}

/**
 * Why `value` cannot be stored in a field of `valueType`, or `undefined` when
 * it can. `string`, `url` and `enum` (and anything unrecognised, which is
 * stored as a string) take any text.
 */
export function customFieldValueProblem(
  valueType: string,
  value: string,
  fieldName = 'This field',
): string | undefined {
  const v = value.trim();
  const quoted = JSON.stringify(value);
  switch (valueType) {
    case 'int':
      return INT.test(v)
        ? undefined
        : `${fieldName} is a whole-number (int) field, so its value must be digits such as 12 — not ${quoted}.`;
    case 'number':
      return NUMBER.test(v)
        ? undefined
        : `${fieldName} is a number field, so its value must be a number such as 12 or 4.5 — not ${quoted}.`;
    case 'date':
      return validDate(v)
        ? undefined
        : `${fieldName} is a date field, so its value must be a date such as 2026-12-01 — not ${quoted}.`;
    case 'boolean':
      return (CUSTOM_BOOLEAN_WORDS as readonly string[]).includes(v.toLowerCase())
        ? undefined
        : `${fieldName} is a yes/no (boolean) field, so its value must be true or false — not ${quoted}.`;
    default:
      return undefined;
  }
}

/** The same check as a Zod schema, for a call that knows the type up front. */
export function customFieldValueSchema(valueType: string, fieldName?: string) {
  return z.string().superRefine((value, ctx) => {
    const problem = customFieldValueProblem(valueType, value, fieldName);
    if (problem !== undefined) ctx.addIssue({ code: 'custom', message: problem });
  });
}
