import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { nextEventId } from '../src/event-id.js';

describe('nextEventId', () => {
  it('sorts in the order the ids were made, past one millisecond’s counter and a clock set back', () => {
    const now = Date.now() + 1_000;
    const ids = Array.from({ length: 10_000 }, () => nextEventId(now));
    ids.push(nextEventId(now - 5_000), nextEventId(now + 5_000));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    expect(z.uuidv7().safeParse(ids.at(-1)).success).toBe(true);
  });
});
