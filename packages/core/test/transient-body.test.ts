import { expect, it } from 'vitest';
import { transientBody } from '../src/transient-body.js';

it('leaves plain text, code, Slack links and entities untouched', () => {
  const text = 'Use Array<T> with x < y &amp; <https://example.test|help> <@U123>';
  expect(transientBody(text)).toEqual({ body: text });
  expect(transientBody(`${'x'.repeat(3999)} more`).body).toBe('x'.repeat(3999));
});
