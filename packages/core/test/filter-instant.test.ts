import { afterAll, describe, expect, it } from 'vitest';
import {
  filterInstant,
  microsecondBound,
  nextMicrosecond,
  postgresMicrosecondBound,
  preciseIsoTimestamp,
  requestInstant,
} from '../src/filter-instant.js';
import { parseOrganisationFilter } from '../src/organisation-filter.js';
import { filterDateInput, legacyToFilter } from '../src/segment-description.js';
import { parseSegmentFilter } from '../src/segment-filter.js';

/**
 * Numeric offsets may omit the colon or minutes, or touch the time with no
 * space between them. `+01` is what Postgres prints for a timestamptz in a
 * session one hour east of UTC; it must not be read as UTC or refused.
 */
const CASES: Array<[string, string | undefined]> = [
  // Attached numeric offsets, every spelling.
  ['2026-06-01 10:00:00+01', '2026-06-01T09:00:00.000Z'],
  ['2026-06-01 10:00:00-07', '2026-06-01T17:00:00.000Z'],
  ['2026-06-01 10:00:00-0700', '2026-06-01T17:00:00.000Z'],
  ['2026-06-01 10:00:00-07:00', '2026-06-01T17:00:00.000Z'],
  ['2026-06-01T10:00:00+0100', '2026-06-01T09:00:00.000Z'],
  ['2026-06-01T10:00:00+01', '2026-06-01T09:00:00.000Z'],
  ['2026-06-01T10:00:00.000+0000', '2026-06-01T10:00:00.000Z'],
  ['2026-06-01T10:00:00.123456+0100', '2026-06-01T09:00:00.123456Z'],
  ['+002026-06-01T10:00:00.123456+0100', '2026-06-01T09:00:00.123456Z'],
  ['+010000-06-01T10:00:00.123456Z', '+010000-06-01T10:00:00.123456Z'],
  ['2026-06-01T24:00:00.000000Z', '2026-06-02T00:00:00.000000Z'],
  ['2026-06-01T24:00:00.000001Z', undefined],
  ['2026/06/01 10:00:00+0100', '2026-06-01T09:00:00.000Z'],
  ['2026/06/01 10:00:00+01', '2026-06-01T09:00:00.000Z'],
  ['June 1, 2026 10:00+0100', '2026-06-01T09:00:00.000Z'],
  ['June 1, 2026 10:00 -0700', '2026-06-01T17:00:00.000Z'],
  ['6/1/2026 10:00:00-07:00', '2026-06-01T17:00:00.000Z'],
  ['2026-03-03 11:23 +1:00', '2026-03-03T10:23:00.000Z'],
  ['2026-03-03 11:23:00 +5:30', '2026-03-03T05:53:00.000Z'],
  ['2026-03-03 11:23 -7', '2026-03-03T18:23:00.000Z'],
  ['6/1/2026 10:00 PM -7', '2026-06-02T05:00:00.000Z'],
  ['6/1/2026 12:15 am +5:30', '2026-05-31T18:45:00.000Z'],
  ['6/1/2026 12:15:00 PM+01', '2026-06-01T11:15:00.000Z'],
  ['6/1/2026 10:00 PM', '2026-06-01T22:00:00.000Z'],
  ['2/30/2026 10:00 PM -7', undefined],
  ['2026-02-30 11:23 +1:00', undefined],
  ['3-7-2026', '2026-03-07T00:00:00.000Z'],
  // A year on its own, a month and year, and a two-digit year all name one.
  ['2026', '2026-01-01T00:00:00.000Z'],
  ['2026-06', '2026-06-01T00:00:00.000Z'],
  ['+010000-01', '+010000-01-01T00:00:00.000Z'],
  ['December 2026', '2026-12-01T00:00:00.000Z'],
  ['12/1/26', '2026-12-01T00:00:00.000Z'],
  ['1 Dec 2026', '2026-12-01T00:00:00.000Z'],
  ['1-Dec-2026', '2026-12-01T00:00:00.000Z'],
  ['Dec-1-2026', '2026-12-01T00:00:00.000Z'],
  ['Mar 3 2026', '2026-03-03T00:00:00.000Z'],
  ['2026-3-3', '2026-03-03T00:00:00.000Z'],
  // Zone-less: UTC on every host.
  ['2026-06-01', '2026-06-01T00:00:00.000Z'],
  ['2026-06-01T10:00', '2026-06-01T10:00:00.000Z'],
  ['2026-06-01 10:00:00', '2026-06-01T10:00:00.000Z'],
  ['June 1, 2026', '2026-06-01T00:00:00.000Z'],
  ['2026/06/01 10:00', '2026-06-01T10:00:00.000Z'],
  ['6/1/2026', '2026-06-01T00:00:00.000Z'],
  // Named zones keep their zone.
  ['2026-06-01T10:00:00Z', '2026-06-01T10:00:00.000Z'],
  ['June 1, 2026 10:00:00Z', '2026-06-01T10:00:00.000Z'],
  ['June 1, 2026 10:00 GMT+0100', '2026-06-01T09:00:00.000Z'],
  ['June 1, 2026 10:00 PDT', '2026-06-01T17:00:00.000Z'],
  ['Mon, 01 Jun 2026 00:00:00 GMT', '2026-06-01T00:00:00.000Z'],
  ['Fri, 21 Nov 1997 23:55:06 -0600', '1997-11-22T05:55:06.000Z'],
  // Days that do not exist are still refused.
  ['2026-02-30', undefined],
  ['2026-02-29Z', undefined],
  ['2026/02/29Z', undefined],
  ['2024-02-29Z', '2024-02-29T00:00:00.000Z'],
  ['2/31/03', undefined],
  ['2 31 03', undefined],
  ['Mon 2/31/03', undefined],
  ['2/31/03, 10:00', undefined],
  ['10:00 2/31/03', undefined],
  ['Mon 3/3/03, 10:00', '2003-03-03T10:00:00.000Z'],
  ['3/3/03', '2003-03-03T00:00:00.000Z'],
  ['2/29/24 23:30 -07:00', '2024-03-01T06:30:00.000Z'],
  ['2026-02-30T10:00:00+0100', undefined],
  ['+002026-02-30T10:00:00Z', undefined],
  ['-000000-02-28', undefined],
  ['Feb 30 2026 10:00+0100', undefined],
];

it('advances one database tick even when a clear has no fractional digits', () => {
  expect(nextMicrosecond('2026-06-01T00:00:00Z')).toBe('2026-06-01T00:00:00.000001Z');
  expect(nextMicrosecond('2026-06-01T00:00:00.123Z')).toBe('2026-06-01T00:00:00.123001Z');
  expect(nextMicrosecond('2026-06-01T23:59:59.999999Z')).toBe('2026-06-02T00:00:00.000Z');
});

const ZONES = ['UTC', 'Europe/London', 'America/Los_Angeles', 'Asia/Kathmandu'];
it('keeps UTC ISO outputs while binding expanded and BC years in PostgreSQL notation', () => {
  const last = '9999-12-31T23:59:59.9999991Z';
  expect(microsecondBound(last, 'ceil')).toBe('+010000-01-01T00:00:00.000Z');
  expect(postgresMicrosecondBound(last, 'ceil')).toBe('10000-01-01T00:00:00.000Z');
  expect(postgresMicrosecondBound('0000-12-31T23:59:59.9999991Z', 'ceil')).toBe(
    '0001-01-01T00:00:00.000Z',
  );
  expect(postgresMicrosecondBound('0000-12-31T23:59:59.9999991Z', 'floor')).toBe(
    '0001-12-31T23:59:59.999999Z BC',
  );
  expect(postgresMicrosecondBound('-004713-11-24T00:00:00.000Z', 'floor')).toBe(
    '4714-11-24T00:00:00.000Z BC',
  );
  expect(postgresMicrosecondBound('-004714-01-01T00:00:00.000Z', 'floor')).toBe('-infinity');
  expect(postgresMicrosecondBound('-004714-01-01T00:00:00.000Z', 'ceil')).toBe(
    '4714-11-24T00:00:00Z BC',
  );
});
const original = process.env.TZ;
afterAll(() => {
  if (original === undefined) delete process.env.TZ;
  else process.env.TZ = original;
});

describe.each(ZONES)('filterInstant under TZ=%s', (zone) => {
  it('retains the ingest parser’s local instant and legacy forms while restoring source fractions', () => {
    process.env.TZ = zone;
    const source = '2026-06-01T10:00:00.123456';
    const local = new Date(source).toISOString();
    expect(preciseIsoTimestamp(source, local)).toBe(local.replace('.123Z', '.123456Z'));
    const padded = '2026-06-01T10:00:00.06405700000';
    expect(preciseIsoTimestamp(padded, new Date(padded).toISOString())).toBe(
      new Date('2026-06-01T10:00:00.064').toISOString().replace('.064Z', '.064057Z'),
    );
    const legacy = 'June 1, 2026 10:00';
    expect(preciseIsoTimestamp(legacy, new Date(legacy).toISOString())).toBe(
      new Date(legacy).toISOString(),
    );
    expect(preciseIsoTimestamp('2026-06-01 10:00:00.123456+01')).toBe(
      '2026-06-01T09:00:00.123456Z',
    );
    // Zero padding past the millisecond is not precision.
    expect(preciseIsoTimestamp('2026-09-20T09:00:00.000000Z', '2026-09-20T09:00:00.000Z')).toBe(
      '2026-09-20T09:00:00.000Z',
    );
    expect(preciseIsoTimestamp('2026-06-01 10:00:00.1234+00')).toBe('2026-06-01T10:00:00.1234Z');
    expect(preciseIsoTimestamp('2026-06-01T10:00:00.123400Z')).toBe('2026-06-01T10:00:00.1234Z');
  });
  it.each(CASES)('%s', (value, expected) => {
    process.env.TZ = zone;
    expect(filterInstant(value)?.text).toBe(expected);
    expect(requestInstant(value)?.text).toBe(expected);
  });

  it('keeps the cutoff of a saved filter without a year', () => {
    process.env.TZ = zone;
    const value = 'Dec 20';
    expect(filterInstant(value)?.text).toBe('2001-12-20T00:00:00.000Z');
    expect(filterDateInput(value)).toBe('2001-12-20');
    const member = legacyToFilter({ activeSince: value });
    expect(parseSegmentFilter(member)).toEqual(member);
    const organisation = { field: 'organisation.last_seen', op: 'after', value };
    expect(parseOrganisationFilter(organisation)).toEqual(organisation);
  });

  it.each([
    'Dec 20',
    '12/01',
    'week 7',
    '7',
    '-7',
    '0',
    'Dec 1 9:5',
    'Dec 1 1:2',
    'Dec 20 1:02:3',
    '12/20 1:2',
    'Dec 1 10:00:1',
    'Dec 1 (2)',
    'Dec 1 (2026)',
    'Jan 1, 10:00 GMT (+1)',
    'June 1, 2026 10:00 (PDT)',
    '2026-002',
    '2026-012',
    'Dec 0020',
    'Dec 0001',
    '0001/06',
    '0012.10',
    '1/Jun/0020',
  ])('refuses %s as a new date bound', (value) => {
    process.env.TZ = zone;
    expect(requestInstant(value)).toBeUndefined();
  });

  it.each([
    ['-000001', '-000001-01-01T00:00:00.000Z'],
    ['+000001', '0001-01-01T00:00:00.000Z'],
    ['2026-Jun-01', '2026-06-01T00:00:00.000Z'],
    ['2026 Jun 1', '2026-06-01T00:00:00.000Z'],
    ['1/Jun/2026', '2026-06-01T00:00:00.000Z'],
    ['Dec 20,2026', '2026-12-20T00:00:00.000Z'],
    ['0001-06', '0001-06-01T00:00:00.000Z'],
  ])('uses the written year of %s', (value, expected) => {
    process.env.TZ = zone;
    expect(requestInstant(value)?.text).toBe(expected);
  });
});
