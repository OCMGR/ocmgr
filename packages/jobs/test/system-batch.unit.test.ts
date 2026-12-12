import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineSystemJob } from '../src/define.js';

it('refuses an unbounded concurrent system fetch without affecting sequential jobs', () => {
  const job = {
    name: 'test.system',
    schema: z.object({}),
    work: { batchSize: 101 },
    run: async () => {},
    prepareBatch: () => async () => {},
  };
  expect(() => defineSystemJob(job)).toThrow('limited to 100');
  expect(defineSystemJob({ ...job, work: { batchSize: 100 } }).work?.batchSize).toBe(100);
  const { prepareBatch: _batch, ...ordinary } = job;
  expect(defineSystemJob(ordinary).work?.batchSize).toBe(101);
});
