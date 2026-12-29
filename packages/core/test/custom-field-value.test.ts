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
    ['date', '0001-01-01'],
    ['date', '0004-02-29'],
    ['date', '0099-12-31T23:59:59Z'],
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
    ['date', '0000-01-01'],
    ['date', '0001-02-29'],
    ['date', '0099-02-29T00:00:00Z'],
    ['date', 'next spring'],
    ['date', '2026-01-01 sometime'],
    ['boolean', 'maybe'],
  ])('refuses %s %j', (type, value) => {
    expect(customFieldValueProblem(type, value, 'Seats')).toMatch(/^Seats is a .* — not /);
  });

  it('keeps typed values within the numeric range used by segment filters', () => {
    const whole = '9'.repeat(131_072);
    const fraction = '1'.repeat(16_383);
    for (const type of ['int', 'number']) {
      expect(customFieldValueProblem(type, `-0${whole}`)).toBeUndefined();
      expect(customFieldValueProblem(type, `${whole}0`)).toMatch(/numeric range/);
    }
    expect(customFieldValueProblem('number', `0.${fraction}`)).toBeUndefined();
    expect(customFieldValueProblem('number', `0.${fraction}1`)).toMatch(/numeric range/);
    expect(customFieldValueProblem('string', `${whole}0`)).toBeUndefined();
  });

  it('is a Zod schema too', () => {
    expect(customFieldValueSchema('int').safeParse('twelve').success).toBe(false);
    expect(customFieldValueSchema('int').safeParse('12').success).toBe(true);
  });
});
