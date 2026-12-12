/**
 * "Save as segment" turns the Members chips and the builder's tree into
 * one definition. The builder allows four levels under an `any` or a
 * "none of" root, while the table `and`s its chips in SQL. Wrapping that
 * tree in the chips' `all` would make five levels and exceed the segment
 * filter limit.
 */
import { safeParseSegmentFilter } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { chipsToFilter } from '../src/lib/member-filter.js';
import type { SegmentFilter } from '../src/lib/segment-filter.js';

const leaf = (n: number): SegmentFilter => ({
  field: 'contact.search',
  op: 'contains',
  value: `term-${n}`,
});
const notTeam: SegmentFilter = { field: 'contact.is_team', op: 'is', value: false };

function evaluate(node: SegmentFilter, truth: (c: SegmentFilter) => boolean): boolean {
  if ('all' in node) return node.all.every((b) => evaluate(b, truth));
  if ('any' in node) return node.any.some((b) => evaluate(b, truth));
  if ('not' in node) return !evaluate(node.not, truth);
  return truth(node);
}

/** A truth table over every leaf and the chip: the saved tree means `chip and tree`. */
function expectSameMeaning(tree: SegmentFilter, saved: SegmentFilter) {
  const leaves = [notTeam, ...[1, 2, 3, 4].map(leaf)];
  const keys = leaves.map((l) => JSON.stringify(l));
  for (let mask = 0; mask < 1 << leaves.length; mask++) {
    const truth = (c: SegmentFilter) => ((mask >> keys.indexOf(JSON.stringify(c))) & 1) === 1;
    expect(evaluate(saved, truth)).toBe(truth(notTeam) && evaluate(tree, truth));
  }
}

describe('chipsToFilter', () => {
  const deep: Array<[string, SegmentFilter]> = [
    ['an any root', { any: [leaf(1), { all: [leaf(2), { any: [leaf(3), leaf(4)] }] }] }],
    ['an any of any', { any: [{ any: [{ any: [leaf(1), leaf(2)] }, leaf(3)] }, leaf(4)] }],
    ['a none root', { not: { any: [leaf(1), { all: [leaf(2), leaf(3)] }, { not: leaf(4) }] } }],
    [
      'a none root with groups',
      { not: { any: [{ any: [leaf(1), leaf(2)] }, { all: [leaf(3), leaf(4)] }] } },
    ],
  ];

  it.each(deep)('keeps %s within four levels and means the same', (_label, tree) => {
    expect(safeParseSegmentFilter(tree).ok).toBe(true);
    const saved = chipsToFilter({}, tree);
    expect(saved).not.toBeNull();
    const parsed = safeParseSegmentFilter(saved);
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    expectSameMeaning(tree, saved as SegmentFilter);
  });

  it('still wraps a shallow tree as it always did', () => {
    const tree: SegmentFilter = { any: [leaf(1), leaf(2)] };
    expect(chipsToFilter({}, tree)).toEqual({ all: [notTeam, tree] });
    expect(chipsToFilter({ team: true }, tree)).toEqual(tree);
  });
});
