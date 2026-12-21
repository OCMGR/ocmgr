import { expect, it } from 'vitest';
import { membershipRecord } from '../src/erasure-subjects.js';

it('parses a rebuild with 200,000 tombstones without overflowing the argument stack', () => {
  const tombstoned = Array.from(
    { length: 200_000 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  );
  const { died } = membershipRecord('cache.rebuilt', { tombstoned });
  expect(died).toHaveLength(tombstoned.length);
  expect(died.at(-1)).toBe(tombstoned.at(-1));
});
