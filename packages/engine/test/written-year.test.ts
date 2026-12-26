import { expect, it } from 'vitest';
import { InvalidInstantError, parseInstant, parseInstantBound } from '../src/instant.js';

it.each(['Dec 0020', '0001/06', 'Dec 20', '12/20 1:2', 'Dec 1 (2026)', '2026-012'])(
  'refuses %s as a request bound',
  (value) => {
    expect(() => parseInstantBound('since', value)).toThrow(InvalidInstantError);
    expect(() => parseInstant('--seen-since', value)).toThrow(InvalidInstantError);
  },
);
