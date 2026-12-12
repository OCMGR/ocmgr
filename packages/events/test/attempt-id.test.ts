import { expect, it } from 'vitest';
import { AttemptId } from '../src/destinations.js';

it('accepts opaque log IDs and UUIDs, refusing empty or path-shaped IDs', () => {
  for (const id of ['attempt_123-abc', '4f31cb8a-efbb-4423-b1ca-ab649ad8d4aa'])
    expect(AttemptId.parse(id)).toBe(id);
  for (const id of ['', '../destination', 'a/b', 'x'.repeat(201)])
    expect(AttemptId.safeParse(id).success).toBe(false);
});
