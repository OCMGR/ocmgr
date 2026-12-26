import { expect, it } from 'vitest';
import {
  extractUrls,
  filterInstant,
  handleForms,
  handleStem,
  requestInstant,
} from '../src/index.js';

/**
 * Anybody who can send a filter, a post or a handle chooses these strings, and
 * one slow call holds the whole process. Each took from two seconds to several
 * minutes at this length while its time grew with the square of the text.
 */
const LENGTH = 128_000;
const long = (chunk: string) => chunk.repeat(LENGTH / chunk.length);

it.each<[string, () => unknown]>([
  ['a date with a long run of spaces', () => filterInstant(`x${long(' ')}x`)],
  ['a date with a long run of digits', () => filterInstant(`${long('1')}x`)],
  ['a requested date with a long run of spaces', () => requestInstant(`x${long(' ')}x`)],
  ['the stem of a handle with many parts', () => handleStem(long('1<'))],
  ['the forms of a handle with many parts', () => handleForms(long('1<'))],
  ['links with unclosed titles', () => extractUrls(long('[a](b ('))],
])('reads %s in linear time', (_, read) => {
  const started = performance.now();
  read();
  expect(performance.now() - started).toBeLessThan(1_000);
});

it('keeps every date form that Date itself writes, with spaces around it', () => {
  const text =
    'Fri Dec 26 2026 10:00:00 GMT+1300 (Chatham Islands Standard Time, the longest zone name)';
  expect(filterInstant(`${' '.repeat(1_000)}${text}\n`)?.text).toBe('2026-12-25T21:00:00.000Z');
  const digits = '1'.repeat(60);
  expect(filterInstant(`2026-12-26T10:00:00.${digits}Z`)?.text).toBe(
    `2026-12-26T10:00:00.${digits}Z`,
  );
});

it('gives a very long handle the stem its short spelling has', () => {
  const handle = `jane_smith${'_1'.repeat(1_000)}`;
  expect(handleStem(handle)).toBe('janesmith');
  expect(handleForms(handle)).toEqual([`janesmith${'1'.repeat(1_000)}`, 'janesmith']);
});
