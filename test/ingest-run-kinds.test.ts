/**
 * Every ingest run kind is classified for usage, explicitly, so a new kind
 * cannot be billed or left free by default.
 */
import { describe, expect, it } from 'vitest';
import { INGEST_RUN_KINDS } from '../packages/db/src/schema/enums.js';
import { INGEST_USAGE_CLASSIFICATION } from '../packages/db/src/usage.js';

describe('ingest run kinds', () => {
  it('classifies every enum kind explicitly for usage', () => {
    expect(Object.keys(INGEST_USAGE_CLASSIFICATION).sort()).toEqual([...INGEST_RUN_KINDS].sort());
    expect(INGEST_USAGE_CLASSIFICATION).toEqual({
      backfill: 'completion',
      webhook: 'live',
      import: 'completion',
      poll: 'completion',
      push: 'live',
    });
  });
});
