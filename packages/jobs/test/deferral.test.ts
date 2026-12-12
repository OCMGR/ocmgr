import type { TenantTx } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { JobDeferredError } from '../src/deferral.js';
import { defineJob, type JobContext, type JobDefinition } from '../src/define.js';
import { createWorker } from '../src/runner.js';

const Payload = z.object({ workspaceId: z.uuid(), n: z.int(), deferred: z.boolean() });
type Payload = z.infer<typeof Payload>;

describe.skipIf(databaseUrl() === null)('tenant contention deferrals', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each([1, 2])(
    'completes %i originals without retries, failures or splitting a batch',
    async (count) => {
      const workspaceId = await seedWorkspace(h.system);
      const batches: number[][] = [];
      const singles: number[] = [];
      const onFailure = vi.fn();
      const log = vi.fn();
      const name = `test.deferral-${count}`;
      async function run(_tx: TenantTx, payloads: Payload[], ctx: JobContext): Promise<void> {
        if (payloads.every((p) => p.deferred)) return;
        throw new JobDeferredError(async () => {
          for (const payload of payloads)
            await ctx.enqueue(
              job,
              { ...payload, deferred: true },
              { startAfter: new Date(Date.now() + 100) },
            );
        });
      }
      const job = defineJob({
        name,
        schema: Payload,
        // Even retryLimit zero must permit any number of contention deferrals.
        queue: { policy: 'short', retryLimit: 0 },
        work: { batchSize: 10, localConcurrency: 1, pollingIntervalSeconds: 1 },
        sendOptions: (p: Payload) => ({ singletonKey: String(p.n) }),
        run: async (tx, p, ctx) => {
          singles.push(p.n);
          await run(tx, [p], ctx);
        },
        runBatch: async (tx, ps, ctx) => {
          batches.push(ps.map((p) => p.n).sort());
          await run(tx, ps, ctx);
        },
      });
      const worker = createWorker({
        db: h.db,
        connectionString: h.url,
        jobs: [job] as unknown as JobDefinition<never>[],
        onFailure,
        log,
      });
      try {
        await worker.start();
        const startAfter = new Date(Date.now() + 1500);
        for (let n = 0; n < count; n++)
          await worker.enqueue(job, { workspaceId, n, deferred: false }, { startAfter });
        await vi.waitFor(
          async () => {
            const rows = await h.superuser.query(
              'select state, retry_count from pgboss.job where name = $1',
              [name],
            );
            expect(rows.rows).toHaveLength(count * 2);
            expect(rows.rows.every((r) => r.state === 'completed' && r.retry_count === 0)).toBe(
              true,
            );
          },
          { timeout: 20000, interval: 50 },
        );
        if (count === 2) {
          expect(batches[0]).toEqual([0, 1]);
          // A contention exception must never replay the original as single jobs.
          expect(singles.length + batches.slice(1).flat().length).toBe(2);
        } else {
          expect(singles).toEqual([0, 0]);
        }
        expect(onFailure).not.toHaveBeenCalled();
        expect(log.mock.calls.some(([message]) => String(message).includes('failed'))).toBe(false);
      } finally {
        await worker.stop();
      }
    },
  );
});
