import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { defineSystemJob, type JobDefinition } from '../src/define.js';
import { createWorker, type Worker } from '../src/runner.js';

async function until(check: () => boolean) {
  const end = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('System batch did not settle');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
describe.skipIf(databaseUrl() === null)('system batch per-job boundary', () => {
  let t: TestDatabase, worker: Worker, workspaceId: string;
  const batches: number[][] = [],
    singles: number[] = [],
    failures: string[] = [];
  const job = defineSystemJob({
    name: 'test.system-batch',
    schema: z.object({ workspaceId: z.uuid(), n: z.number() }),
    queue: { retryLimit: 0, expireInSeconds: 10 },
    work: { localConcurrency: 1, batchSize: 100 },
    run: async () => {
      throw new Error('Must use the prepared handler');
    },
    prepareBatch: (payloads, deadline) => {
      expect(deadline).toBeGreaterThan(Date.now());
      batches.push(payloads.map((p) => p.n));
      let ready = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return async (p, ctx) => {
        expect(ctx.signal?.aborted).toBe(false);
        if (++ready === payloads.length) release();
        await gate; // Sequential system execution would deadlock here.
        singles.push(p.n);
        if (p.n === 42) throw new Error('one poison row');
      };
    },
  });
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
      onFailure: async (_error, context) => {
        failures.push(context.jobId);
      },
    });
    await worker.start();
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });
  it('handles 101 already pending jobs in bounded batches, with one independent failure', async () => {
    const startAfter = new Date(Date.now() + 2000);
    await Promise.all(
      Array.from({ length: 101 }, (_, n) =>
        worker.enqueue(job, { workspaceId, n }, { startAfter }),
      ),
    );
    await until(() => singles.length === 101 && failures.length === 1);
    expect(batches.every((batch) => batch.length <= 100)).toBe(true);
    expect(new Set(singles).size).toBe(101);
    expect(failures).toHaveLength(1);
  });
});
