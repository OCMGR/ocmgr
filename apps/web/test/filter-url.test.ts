import { describe, expect, it } from 'vitest';
import { decodeFilter, encodeFilter } from '../src/lib/filter-url.js';
import { describeFilter, type SegmentFilter, toBuilderRoot } from '../src/lib/segment-filter.js';

describe('shared filter URLs', () => {
  it('rejects invalid UTF-8 without changing a filter value to a replacement character', () => {
    const filter: SegmentFilter = { field: 'contact.company', op: 'contains', value: 'É\uFFFD' };
    const invalid = Buffer.concat([
      Buffer.from('{"field":"contact.company","op":"contains","value":"É'),
      Buffer.of(0xff),
      Buffer.from('"}'),
    ]);
    expect(decodeFilter(invalid.toString('base64url'), 'member')).toBeUndefined();
    expect(decodeFilter(encodeFilter(filter), 'member')).toEqual(filter);
  });

  it('accepts full or omitted padding but refuses partial padding', () => {
    const filter: SegmentFilter = { field: 'contact.has_email', op: 'is', value: true };
    const encoded = encodeFilter(filter);
    expect(decodeFilter(encoded)).toEqual(filter);
    expect(decodeFilter(`${encoded}==`)).toEqual(filter);
    expect(decodeFilter(`${encoded}=`)).toBeUndefined();
  });

  it.each([
    { field: 'contact.company', op: 'is', value: null },
    { all: [null] },
    { field: 'activity.count', op: 'gte', value: 1, where: { types: 'comment' } },
  ])('refuses malformed trees before a screen renders them: %j', (raw) => {
    const decoded = decodeFilter(encodeFilter(raw as unknown as SegmentFilter));
    expect(() => describeFilter(decoded, [])).not.toThrow();
    expect(() => toBuilderRoot(decoded)).not.toThrow();
    expect(decoded).toBeUndefined();
  });

  it.each([
    { field: 'contact.company', op: 'contains', value: 'Acme' },
    { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
    { field: 'organisation.members', op: 'gte', value: 3 },
  ] satisfies SegmentFilter[])('preserves valid member and organization filters: %j', (raw) => {
    expect(decodeFilter(encodeFilter(raw))).toEqual(raw);
  });
});
