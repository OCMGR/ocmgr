import { afterEach, describe, expect, it } from 'vitest';
import { TRANSFORMS } from '../src/index.js';

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

it('maps a digit-only GitHub login to the same ref as its profile URL', () => {
  expect(TRANSFORMS.github_ref('@12345')).toBe('github-login:12345');
  expect(TRANSFORMS.github_ref('https://github.com/12345')).toBe('github-login:12345');
});

describe('datetime', () => {
  it('reads a date and time with no offset as UTC, wherever the import runs', () => {
    // `Date` reads this form in the machine's zone: the same file imported on a
    // laptop in New York and on a UTC server would give different instants.
    process.env.TZ = 'America/New_York';
    expect(TRANSFORMS.datetime('2026-03-03 10:00:00')).toBe('2026-03-03T10:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03T10:00')).toBe('2026-03-03T10:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03 10:00:00.250')).toBe('2026-03-03T10:00:00.250Z');
    expect(TRANSFORMS.datetime('2026-03-03')).toBe('2026-03-03T00:00:00.000Z');
    // An explicit offset is still honoured.
    expect(TRANSFORMS.datetime('2026-03-03T10:00:00-05:00')).toBe('2026-03-03T15:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03 10:00:00 UTC')).toBe('2026-03-03T10:00:00.000Z');
    expect(TRANSFORMS.datetime('not a date')).toBeNull();
  });
  it('reads the forms a spreadsheet writes as UTC too', () => {
    process.env.TZ = 'America/New_York';
    expect(TRANSFORMS.datetime('3/4/2026 10:22:33')).toBe('2026-03-04T10:22:33.000Z');
    expect(TRANSFORMS.datetime('Mar 4, 2026')).toBe('2026-03-04T00:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-04 9:05')).toBe('2026-03-04T09:05:00.000Z');
  });
  it('refuses a day that does not exist instead of moving it to the next month', () => {
    expect(TRANSFORMS.datetime('2026-02-30')).toBeNull();
    expect(TRANSFORMS.datetime('2026-02-30 10:00')).toBeNull();
    expect(TRANSFORMS.datetime('2/30/2026')).toBeNull();
    expect(TRANSFORMS.datetime('2028-02-29')).toBe('2028-02-29T00:00:00.000Z');
  });
});
