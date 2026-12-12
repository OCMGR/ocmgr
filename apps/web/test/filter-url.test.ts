import { describe, expect, it } from 'vitest';
import { decodeFilter, encodeFilter } from '../src/lib/filter-url.js';
import { describeFilter, type SegmentFilter, toBuilderRoot } from '../src/lib/segment-filter.js';

describe('shared filter URLs', () => {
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
