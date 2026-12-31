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

it.each([
  ['github_ref', 'HTTPS://github.com/person9', 'github:person9'],
  ['twitter_ref', 'hTtP://x.com/person9', 'twitter:person9'],
  ['linkedin_ref', 'Https://www.linkedin.com/in/person9', 'linkedin:person9'],
  ['linkedin_ref', 'IN/Person9', 'linkedin:person9'],
  ['linkedin_ref', 'in/person9/extra', null],
  ['linkedin_ref', 'in/https://linkedin.com/in/person9', null],
  ['linkedin_ref', 'github.com/person9', null],
  ['github_ref', 'in/person9', null],
  ['github_ref', 'HTTPS://x.com/person9', null],
  ['github_ref', 'github.com/person9', 'github:person9'],
] as const)('reads %s from %s', (transform, url, expected) => {
  expect(TRANSFORMS[transform](url)).toBe(expected);
});

it.each([
  ['https://api.calendly.com', null],
  ['https://api.calendly.com/?page=1', null],
  ['//api.calendly.com/#details', null],
  ['https://api.calendly.com/scheduled_events/EV-1/?page=1', 'EV-1'],
  ['scheduled_events/EV-1', 'EV-1'],
  ['EV-1', 'EV-1'],
  ['https://api.calendly.com/EV-1/..', null],
])('extracts an ID only from a path in %s', (uri, expected) => {
  expect(TRANSFORMS.last_segment(uri)).toBe(expected);
});

describe('datetime', () => {
  it.each(['UTC', 'America/New_York'])('keeps one-digit offsets under TZ=%s', (tz) => {
    process.env.TZ = tz;
    expect(TRANSFORMS.datetime('2026-03-03 11:23 +1:00')).toBe('2026-03-03T10:23:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03 11:23:00 +5:30')).toBe('2026-03-03T05:53:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03 11:23 -7')).toBe('2026-03-03T18:23:00.000Z');
    expect(TRANSFORMS.datetime('6/1/2026 10:00 PM -7')).toBe('2026-06-02T05:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-02-30 11:23 +1:00')).toBeNull();
    expect(TRANSFORMS.datetime('3-7-2026')).toBe('2026-03-07T00:00:00.000Z');
    expect(TRANSFORMS.datetime('Mar 3 2026')).toBe('2026-03-03T00:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-3-3')).toBe('2026-03-03T00:00:00.000Z');
  });
  it('only accepts UTC years from 1 through 9999', () => {
    expect(TRANSFORMS.datetime('0000-02-29')).toBeNull();
    expect(TRANSFORMS.datetime('9999-12-31T23:00:00-02:00')).toBeNull();
    expect(TRANSFORMS.datetime('0001-01-01')).toBe('0001-01-01T00:00:00.000Z');
    expect(TRANSFORMS.datetime('0099-01-01')).toBe('0099-01-01T00:00:00.000Z');
  });
  it('drops impossible dates without rejecting valid leap days', () => {
    expect(TRANSFORMS.datetime('2026-02-30')).toBeNull();
    expect(TRANSFORMS.datetime('2025-02-29T01:15:00-08:00')).toBeNull();
    expect(TRANSFORMS.datetime('2024-02-29T23:00:00-02:00')).toBe('2024-03-01T01:00:00.000Z');
  });
  it('reads a date and time with no offset as UTC, wherever the import runs', () => {
    // `Date` reads this form in the machine's zone: the same file imported on a
    // laptop in New York and on a UTC server would give different instants.
    process.env.TZ = 'America/New_York';
    expect(TRANSFORMS.datetime('2026-03-03 10:00:00')).toBe('2026-03-03T10:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03T10:00')).toBe('2026-03-03T10:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03 10:00:00.250')).toBe('2026-03-03T10:00:00.250Z');
    expect(TRANSFORMS.datetime('2026-03-03')).toBe('2026-03-03T00:00:00.000Z');
    expect(TRANSFORMS.datetime('2026-03-03T10:00:00.06405700000')).toBe('2026-03-03T10:00:00.064Z');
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
