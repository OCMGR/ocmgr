import { describe, expect, it } from 'vitest';
import { customFieldValueProblem, customFieldValueSchema } from '../src/custom-field-value.js';

// The shapes the segment compiler reads, checked on a write.
describe('customFieldValueProblem', () => {
  it.each([
    ['int', '12'],
    ['int', '-3'],
    ['number', '4.5'],
    ['number', ' 7 '],
    ['date', '2026-12-01'],
    ['date', '2026-12-01T09:00:00.000Z'],
    ['boolean', 'TRUE'],
    ['boolean', 'no'],
    ['string', 'anything'],
    ['url', 'not checked'],
    ['enum', 'gold'],
  ])('accepts %s %j', (type, value) => {
    expect(customFieldValueProblem(type, value)).toBeUndefined();
  });

  it.each([
    ['int', 'twelve'],
    ['int', '4.5'],
    ['number', '1,000'],
    ['date', '2026-02-30'],
    ['date', 'next spring'],
    ['date', '2026-01-01 sometime'],
    ['boolean', 'maybe'],
  ])('refuses %s %j', (type, value) => {
    expect(customFieldValueProblem(type, value, 'Seats')).toMatch(/^Seats is a .* — not /);
  });

  it('is a Zod schema too', () => {
    expect(customFieldValueSchema('int').safeParse('twelve').success).toBe(false);
    expect(customFieldValueSchema('int').safeParse('12').success).toBe(true);
  });
});
