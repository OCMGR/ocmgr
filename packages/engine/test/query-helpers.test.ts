import { expect, it } from 'vitest';
import { InvalidCursorError } from '../src/errors.js';
import {
  decodeCursor,
  decodeKeysetCursor,
  decodeMemberSortCursor,
  encodeCursor,
  encodeKeysetCursor,
  encodeMemberSortCursor,
} from '../src/query-helpers.js';

const id = '00000000-0000-4000-8000-000000000001';
it.each([
  '2026-02-30T00:00:00Z',
  '2026-02-29T00:00:00Z',
  '1900-02-29T00:00:00Z',
  '2026-04-31T00:00:00Z',
  '2026-01-00T00:00:00Z',
  '0000-01-01T00:00:00Z',
  '2026-13-01T00:00:00Z',
  '2026-01-01T24:00:00Z',
  '2026-01-01T00:60:00Z',
  '2026-01-01T00:00:60Z',
  '2026-01-01T00:00:00+25:00',
  '2026-01-01T00:00:00.1234567Z',
  '2026-01-01',
  'January 1, 2026',
  '2026-01-01T00:00:00',
  '2026-02-30 00:00:00+00',
  '294277-01-01 00:00:00+00',
  '294276-12-31 23:59:59-01',
  '4714-11-23 23:59:59+00 BC',
  '4714-11-24 00:00:00+01 BC',
  '0002-02-29 00:00:00+00 BC',
])('rejects invalid timestamp %s before it reaches PostgreSQL', (time) => {
  for (const kind of ['member', 'activity'] as const)
    expect(() => decodeKeysetCursor(encodeKeysetCursor(kind, time, id), kind)).toThrow(
      InvalidCursorError,
    );
});
it.each([
  '2024-02-29T00:00:00Z',
  '2000-02-29T00:00:00Z',
  '2026-09-01T10:00:00.123456Z',
  '2026-09-01 10:00:00.123456+00',
  '2026-09-01T10:00:00.000001+05:30',
  '2026-09-01T10:00:00.999999-04:00',
  '10000-01-01 00:00:00.123456+00',
  '294276-12-31 23:59:59.999999+00',
  '294277-01-01 00:00:00+01',
  '0001-02-29 00:00:00+00 BC',
  '4714-11-24 00:00:00+00 BC',
  '4714-11-23 23:00:00-01 BC',
  'infinity',
  '-infinity',
])('preserves timestamp precision verbatim: %s', (time) => {
  for (const kind of ['member', 'activity'] as const)
    expect(decodeKeysetCursor(encodeKeysetCursor(kind, time, id), kind)).toEqual({ time, id });
  for (const sort of ['first_seen', 'most_active'] as const) {
    const cursor = sort === 'first_seen' ? { sort, time, id } : { sort, time, id, count: 0 };
    expect(decodeMemberSortCursor(encodeMemberSortCursor(cursor), sort)).toEqual({
      keyset: cursor,
    });
  }
});
it('retains member null timestamps and legacy offsets', () => {
  expect(decodeKeysetCursor(encodeKeysetCursor('member', null, id), 'member')).toEqual({
    time: null,
    id,
  });
  expect(() => decodeKeysetCursor(encodeKeysetCursor('activity', null, id), 'activity')).toThrow(
    InvalidCursorError,
  );
  expect(decodeKeysetCursor(encodeCursor(20), 'member')).toEqual({ offset: 20 });
});

it.each(
  [1e20, 2 ** 53, -1, 1.5, Number.MAX_VALUE, null, false, true, '1', [], [1]].map((o) => ({ o })),
)('refuses malformed offset $o before querying the database', ({ o }) => {
  const cursor = Buffer.from(JSON.stringify({ o }), 'utf8').toString('base64url');
  expect(() => decodeCursor(cursor)).toThrow(InvalidCursorError);
  expect(() => decodeKeysetCursor(cursor, 'member')).toThrow(InvalidCursorError);
});
it('still accepts the largest safe offset', () => {
  expect(decodeCursor(encodeCursor(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
});

it('pages the unranked tail with a distinct tag and preserves zero-count ranked cursors', () => {
  for (const count of [-1, 0, 12]) {
    const cursor = { sort: 'most_active' as const, count, time: null, id };
    expect(decodeMemberSortCursor(encodeMemberSortCursor(cursor), 'most_active')).toEqual({
      keyset: cursor,
    });
  }
  for (const [k, n] of [
    ['member_most_active', -1],
    ['member_most_active_unranked', 0],
    ['member_most_active_unranked', -2],
  ]) {
    const cursor = Buffer.from(JSON.stringify({ k, n, t: null, id })).toString('base64url');
    expect(() => decodeMemberSortCursor(cursor, 'most_active')).toThrow(InvalidCursorError);
  }
});
