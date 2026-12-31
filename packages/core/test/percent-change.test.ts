import { expect, it } from 'vitest';
import { percentChange } from '../src/percent-change.js';

it.each([
  [0, 0, null],
  [5, 0, null],
  [8, 8, 0],
  [9, 8, 13],
  [7, 8, -13],
  [0, 8, -100],
  [1_005_000_000, 1_000_000_000, 1],
  [171, 200, -15],
  [229, 200, 15],
  [2, 3, -33],
  [5, 3, 67],
  [999, 1000, 0],
  [0.875, 1, -13],
] as const)('change to %s from %s is %s percent', (current, previous, expected) => {
  expect(percentChange(current, previous)).toBe(expected);
});
