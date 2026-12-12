/**
 * `runBatch` runs one fetch's jobs for a workspace in one transaction, and
 * never decides a job's fate except "completed": if it throws, every job in
 * the group goes through `run` on its own, so a poison payload still fails
 * alone and its neighbours complete.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { defineJob, type JobDefinition } from '../src/define.js';
import { createWorker, type Worker } from '../src/runner.js';

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the jobs');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(databaseUrl() === null)('runBatch', () => {
  let t: TestDatabase;
  let worker: Worker;
  let workspaceId: string;
  const batches: number[][] = [];
  const singles: number[] = [];
  const failed: number[] = [];

  const Payload = z.object({ workspaceId: z.uuid(), n: z.number(), poison: z.boolean() });
  const job = defineJob({
    name: 'test.run-batch',
    schema: Payload,
    queue: { retryLimit: 0, expireInSeconds: 60 },
    work: { localConcurrency: 1, batchSize: 10, pollingIntervalSeconds: 1 },
    run: async (_tx, payload) => {
      if (payload.poison) {
        failed.push(payload.n);
        throw new Error('poison');
      }
      singles.push(payload.n);
    },
    runBatch: async (_tx, payloads) => {
      if (payloads.some((p) => p.poison)) throw new Error('poison in the batch');
      batches.push(payloads.map((p) => p.n).sort());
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
    });
    await worker.start();
  }, 180_000);
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  // The same start time puts every job in one fetch.
  const send = (ns: number[], poison: number | null, startAfter: Date) =>
    Promise.all(
      ns.map((n) => worker.enqueue(job, { workspaceId, n, poison: n === poison }, { startAfter })),
    );

  it('runs one fetch for a workspace as one batch', async () => {
    await send([1, 2, 3, 4, 5], null, new Date(Date.now() + 2_000));
    await until(() => batches.flat().length + singles.length >= 5);
    expect(batches).toEqual([[1, 2, 3, 4, 5]]);
    expect(singles).toEqual([]);
  });

  it('falls back to one at a time when the batch throws, so only the poison job fails', async () => {
    batches.length = 0;
    await send([11, 12, 13], 12, new Date(Date.now() + 2_000));
    await until(() => singles.length + failed.length >= 3);
    expect(batches).toEqual([]);
    expect(singles.sort()).toEqual([11, 13]);
    expect(failed).toEqual([12]);
  });
});
