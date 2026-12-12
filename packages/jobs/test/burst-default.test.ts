import { describe, expect, it } from 'vitest';
import { burstThreshold } from '../src/runner.js';

describe('burstThreshold', () => {
  it('bursts one-at-a-time queues through a backlog by default', () => {
    expect(burstThreshold({ localConcurrency: 8 })).toBe(1);
    expect(burstThreshold({ batchSize: 1 })).toBe(1);
  });
  it('leaves batching queues to burstWhenBatchFull', () => {
    expect(burstThreshold({ batchSize: 25, burstWhenBatchFull: true })).toBeUndefined();
  });
  it('keeps an explicit threshold, and 0 turns bursting off', () => {
    expect(burstThreshold({ burstWhenReadyExceeds: 50 })).toBe(50);
    expect(burstThreshold({ burstWhenReadyExceeds: 0 })).toBeUndefined();
  });
});
