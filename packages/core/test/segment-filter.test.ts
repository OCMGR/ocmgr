/**
 * The filter language's own complaints (ADR 0025).
 *
 * The walker exists so that the problem a person needs arrives first and alone
 * — `safeParseSegmentFilter` is what every surface renders — so what is tested
 * here is the *messages*, not just that a bad tree is refused.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_LIST_VALUES,
  MAX_WITHIN_DAYS,
  parseSegmentFilter,
  SegmentConditionValue,
  safeParseSegmentFilter,
} from '../src/segment-filter.js';

const problems = (json: unknown): { path: string; message: string }[] => {
  const result = safeParseSegmentFilter(json);
  return result.ok ? [] : result.problems;
};

describe('a misspelled group key', () => {
  it('is named once, rather than read as a condition nobody wrote', () => {
    const found = problems({ alll: [{ field: 'contact.company', op: 'is', value: 'Acme' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('(root)');
    expect(found[0]?.message).toContain('"alll" is not a key');
    expect(found[0]?.message).toContain('all, any, not');
    // A field and an operator the caller never wrote must not mask the error.
    expect(found.some((p) => p.message.includes('expected string'))).toBe(false);
    expect(found.some((p) => p.path.endsWith('op'))).toBe(false);
  });

  it('keeps a close group spelling ahead of a distant condition-key suggestion', () => {
    const found = problems({ an: [{ field: 'contact.company', op: 'is', value: 'Acme' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('"an" is not a key');
    expect(found[0]?.message).toContain('all, any, not');
  });

  it('catches a key that is a group in the wrong case', () => {
    const found = problems({ All: [{ field: 'contact.company', op: 'is', value: 'Acme' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('"All" is not a key');
  });

  it('catches any single unknown key whose value is an array', () => {
    const found = problems({ either: [{ field: 'contact.company', op: 'is', value: 'Acme' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('"either" is not a key');
  });

  it('names it where it is, not only at the root', () => {
    const found = problems({ all: [{ ntot: { field: 'contact.company', op: 'is', value: 'x' } }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('all[0]');
    expect(found[0]?.message).toContain('"ntot" is not a key');
  });

  it("leaves a real condition's complaints alone", () => {
    const found = problems({ field: 'contact.compnay', op: 'contains', value: 'Acme' });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('is not a field');
  });

  it('still complains about a condition that is missing its field', () => {
    // Two keys, neither of them a near-miss: this is a condition somebody got
    // wrong, and the condition checker has the better message for it.
    const found = problems({ op: 'contains', value: 'Acme' });
    expect(found.some((p) => p.path.endsWith('field'))).toBe(true);
  });
});

describe('a misspelled condition key', () => {
  it.each([
    ['feild', 'field', 'contact.company'],
    ['po', 'op', 'is'],
    ['vlaue', 'value', ['a']],
    ['wheer', 'where', { source: 'github' }],
    ['Field', 'field', 'contact.company'],
  ])('names %s once and suggests %s', (key, intended, value) => {
    const found = problems({ [key]: value });
    expect(found).toEqual([
      { path: key, message: `"${key}" is not a condition key; did you mean "${intended}"?` },
    ]);
  });

  it('preserves the full nested path without missing-field or operator noise', () => {
    expect(problems({ not: { all: [{ any: [{ feild: 'contact.company' }] }] } })).toEqual([
      {
        path: 'not.all[0].any[0].feild',
        message: '"feild" is not a condition key; did you mean "field"?',
      },
    ]);
  });

  it('refuses a typo beside otherwise valid keys', () => {
    const found = problems({ field: 'contact.company', op: 'is', value: 'Acme', vlaue: 'Other' });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('vlaue');
  });

  it.each(['field', 'op', 'value', 'where'])(
    'does not call legitimate %s an array group',
    (key) => {
      const found = problems({ [key]: ['a'] });
      expect(found.some((p) => p.message.includes('is not a key'))).toBe(false);
      expect(found.some((p) => p.path === 'field')).toBe(true);
    },
  );

  it('keeps strict unknown-key and nested where validation', () => {
    expect(problems({ field: 'contact.company', op: 'is', value: 'Acme', surprise: true })).toEqual(
      [{ path: '(root)', message: 'Unrecognized key: "surprise"' }],
    );
    const found = problems({
      all: [{ field: 'activity.count', op: 'gte', value: 1, where: { type: ['issue'] } }],
    });
    expect(found).toEqual([{ path: 'all[0].where', message: 'Unrecognized key: "type"' }]);
  });

  it('accepts legitimate array values and where clauses unchanged', () => {
    expect(
      problems({
        all: [
          { field: 'contact.tags', op: 'any_of', value: ['a'] },
          { field: 'activity.count', op: 'gte', value: 1, where: { types: ['issue'] } },
        ],
      }),
    ).toEqual([]);
  });
});

describe('a good filter', () => {
  it('parses', () => {
    expect(
      problems({
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          { not: { field: 'contact.is_team', op: 'is', value: true } },
        ],
      }),
    ).toEqual([]);
  });
});

describe('activity narrowing limits', () => {
  it('bounds the type list with the shared list limit and names its nested path', () => {
    const types = Array.from({ length: MAX_LIST_VALUES + 1 }, (_, i) => `type-${i}`);
    const condition = { field: 'activity.count', op: 'gte', value: 1, where: { types } };
    expect(problems({ all: [condition] })).toEqual([
      {
        path: 'all[0].where.types',
        message: `an activity type list may hold ${MAX_LIST_VALUES} values; this holds more`,
      },
    ]);
    types.pop();
    expect(problems(condition)).toEqual([]);
  });
});

describe('condition value diagnostics', () => {
  it('keeps specific schema paths and bound messages when the union supplies them', () => {
    const found = problems({
      field: 'contact.first_seen',
      op: 'within_last',
      value: { days: MAX_WITHIN_DAYS + 1 },
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('value.days');
    expect(found[0]?.message).toContain(String(MAX_WITHIN_DAYS));
    const empty = problems({ field: 'contact.tags', op: 'any_of', value: [] });
    expect(empty).toHaveLength(1);
    expect(empty[0]?.path).toBe('value');
    expect(empty[0]?.message).toContain('>=1');
  });

  it('names the list bound at the full nested path and retains the exact boundary', () => {
    const values = Array.from({ length: MAX_LIST_VALUES + 1 }, (_, i) => `tag-${i}`);
    const condition = { field: 'contact.tags', op: 'any_of', value: values };
    expect(SegmentConditionValue.safeParse(values).success).toBe(false);
    expect(problems({ not: { all: [condition] } })).toEqual([
      {
        path: 'not.all[0].value',
        message: `any_of on contact.tags takes an array of 1 to ${MAX_LIST_VALUES} string values.`,
      },
    ]);
    values.pop();
    expect(SegmentConditionValue.safeParse(values).success).toBe(true);
    expect(problems(condition)).toEqual([]);
  });

  it.each([
    { field: 'contact.tags', op: 'none_of', value: ['valid', null], expected: 'string values' },
    {
      field: 'organisation.member_count',
      op: 'between',
      value: [1, null],
      expected: 'pair of numbers',
    },
    { field: 'contact.is_team', op: 'is', value: {}, expected: 'true or false' },
  ])('explains the expected value for $field $op', ({ field, op, value, expected }) => {
    const found = problems({ field, op, value });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('value');
    expect(found[0]?.message).toContain(`${op} on ${field}`);
    expect(found[0]?.message).toContain(expected);
  });
});

it('explains an unsupported operator even when its value exceeds the list limit', () => {
  expect(() =>
    parseSegmentFilter({
      field: 'contact.name',
      op: 'any_of',
      value: Array.from({ length: 201 }, (_, n) => `name${n}`),
    }),
  ).toThrow('is not an operator for contact.name');
});

// Future windows use the same bounded days value as past windows.
it('accepts within_next on a custom date field', () => {
  expect(
    safeParseSegmentFilter({
      field: 'contact.custom.renewal',
      op: 'within_next',
      value: { days: 30 },
    }).ok,
  ).toBe(true);
});
