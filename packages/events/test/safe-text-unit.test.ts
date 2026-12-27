import { expect, it } from 'vitest';
import { expectLinearTime } from '../../core/test/linear-time.js';
import { safeText } from '../src/safe-text.js';

it('omits the whole token that holds an address, wherever it stands', () => {
  expect(safeText('<ada@example.org>, then grace@example.org\tand Lin')).toBe(
    '[address omitted] then [address omitted] and Lin',
  );
});

it('reads a long token with no address in linear time', () => {
  expect(safeText('a'.repeat(128_000))).toHaveLength(128_000);
  expectLinearTime((n) => safeText('a'.repeat(n)));
});
