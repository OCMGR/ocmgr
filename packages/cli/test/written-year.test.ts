import { expect, it } from 'vitest';
import { CliError } from '../src/cli-error.js';
import { isoDate } from '../src/date-flag.js';

it.each(['Dec 0020', '0001/06', 'Dec 20', 'Dec 1 9:5', 'Dec 1 (2026)', '2026-002'])(
  'refuses %s as a date flag',
  (value) => {
    expect(() => isoDate(value, '--since')).toThrow(CliError);
  },
);
