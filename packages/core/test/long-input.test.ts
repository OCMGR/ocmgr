import { expect, it } from 'vitest';
import {
  boundMarkRuns,
  canonicalInstanceValue,
  companyNameKey,
  extractUrls,
  filterInstant,
  handleForms,
  handleNameRelation,
  handleStem,
  maskEmailsIn,
  normaliseName,
  preciseIsoTimestamp,
  requestInstant,
} from '../src/index.js';
import { expectLinearTime } from './linear-time.js';

/**
 * Anybody who can send a filter, a post or a handle chooses these strings, and
 * one slow call holds the whole process.
 */
const long = (chunk: string, length: number) => chunk.repeat(length / chunk.length);

it.each<[string, (length: number) => unknown]>([
  ['a date with a long run of spaces', (n) => filterInstant(`x${long(' ', n)}x`)],
  ['a date with a long run of digits', (n) => filterInstant(`${long('1', n)}x`)],
  ['a requested date with a long run of spaces', (n) => requestInstant(`x${long(' ', n)}x`)],
  [
    'a fraction with a long run of zeros',
    (n) => preciseIsoTimestamp(`2026-01-01T00:00:00.${long('0', n)}1Z`),
  ],
  ['the stem of a handle with many parts', (n) => handleStem(long('1<', n))],
  ['the stem of a handle with many first words', (n) => handleStem(`${long('the_', n)}ada`)],
  ['the forms of a handle with many parts', (n) => handleForms(long('1<', n))],
  ['links with unclosed titles', (n) => extractUrls(long('[a](b (', n))],
  [
    'links that share the end of a title',
    (n) => extractUrls(`${long('[a](b (', n / 2)})${long(' ', n / 2)}x`),
  ],
  ['a handle with a long run of marks', (n) => handleStem(`a${long('\u0301\u0316', n)}`)],
  ['a name with a long run of marks', (n) => normaliseName(`a${long('\u0301\u0316', n)}`)],
  ['a name with a long run of voicing signs', (n) => normaliseName(`a${long('\uff9e\u0316', n)}`)],
  ['a company with a long run of marks', (n) => companyNameKey(`a${long('\u0301\u0316', n)}`)],
  ['a domain with a long run of marks', (n) => maskEmailsIn(`a@b${long('\u0301\u0316', n)}.com`)],
  [
    'an address with many slashes',
    (n) => canonicalInstanceValue(`https://a.example/${long('/', n)}x`),
  ],
])('reads %s in linear time', (_, read) => expectLinearTime(read));

it('keeps every date form that Date itself writes, with spaces around it', () => {
  const text =
    'Fri Dec 26 2026 10:00:00 GMT+1300 (Chatham Islands Standard Time, the longest zone name)';
  expect(filterInstant(`${' '.repeat(1_000)}${text}\n`)?.text).toBe('2026-12-25T21:00:00.000Z');
});

it('reads a date however many digits or spaces it is padded with', () => {
  const padded = `2026-01-01T00:00:00.123456${'0'.repeat(1_000)}Z`;
  expect(filterInstant(padded)?.at.toISOString()).toBe('2026-01-01T00:00:00.123Z');
  expect(requestInstant(padded)?.text).toBe(padded);
  expect(preciseIsoTimestamp(padded)).toBe('2026-01-01T00:00:00.123456Z');
  expect(requestInstant(`June${' '.repeat(1_000)}1, 2026`)?.text).toBe('2026-06-01T00:00:00.000Z');
});

it('gives a very long handle the stem its short spelling has', () => {
  const handle = `jane_smith${'_1'.repeat(1_000)}`;
  expect(handleStem(handle)).toBe('janesmith');
  const forms = handleForms(handle);
  expect(forms[0]).toBe(`janesmith${'1'.repeat(1_000)}`);
  expect(forms.at(-1)).toBe('janesmith');
});

it('never calls a very long handle independent of the name', () => {
  // The stem is `jsukh`: only the form before it is the name.
  for (const length of [20, 512, 513, 5_000]) {
    const handle = `jsukh${'_'.repeat(length - 10)}dev42`;
    expect(handleStem(handle)).toBe('jsukh');
    expect(handleNameRelation(handle, ['Jane Sukhdev']).dependence).toBe('derived');
  }
  const last = 'a'.repeat(509);
  expect(handleNameRelation(`j${last}_dev42`, [`Jane ${last}dev`]).dependence).toBe('derived');
  expect(handleNameRelation(`j${last}_dev42`, []).dependence).toBe('independent');
});

it('takes no URL from a link title, however long the title is', () => {
  const title = 'github.com/editor '.repeat(500);
  expect(extractUrls(`[Ada](https://github.com/ada "${title}") and github.com/grace`)).toEqual([
    'https://github.com/ada',
    'github.com/grace',
  ]);
});

it('keeps an ordinary run of marks whole', () => {
  const marks = '\u0316\u0301'.repeat(128);
  expect(boundMarkRuns(`a${marks}b`)).toBe(`a${marks}b`);
  expect(boundMarkRuns(`a${marks}\u0301b`)).toBe(`a${marks}b`);
  expect(normaliseName(`Ade\u0301${'\u0301'.repeat(1_000)} Lovelace`)).toBe('ade lovelace');
});

it('reads the link after a title that a backslash and a line break leave open', () => {
  expect(extractUrls('[a](b (draft\\\n\n[me](https://github.com/ada (bio))')).toEqual([
    'https://github.com/ada',
  ]);
});
