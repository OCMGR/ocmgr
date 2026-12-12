/**
 * pg-boss gives up on a job at its expiry and fails it, and the handler carries
 * on unless something tells it not to. The runner hands that signal on; what a
 * handler does with it is the handler's business.
 */
import { getEventListeners } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { defineJob, defineSystemJob, type JobDefinition } from '../src/define.js';
import { createWorker, type Worker } from '../src/runner.js';

async function until(check: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the job');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(databaseUrl() === null)('the job context signal', () => {
  let t: TestDatabase;
  let worker: Worker;
  let workspaceId: string;
  interface Seen {
    signal: AbortSignal | undefined;
    abortedAtStart: boolean | undefined;
    finished: boolean;
  }
  const seen: { expiring?: Seen; quick?: Seen } = {};
  const note = (signal: AbortSignal | undefined): Seen => ({
    signal,
    abortedAtStart: signal?.aborted,
    finished: false,
  });

  const untilAborted = (signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      if (!signal) return reject(new Error('no signal'));
      signal.addEventListener('abort', () => resolve(), { once: true });
    });

  /** Listens, and stops when told: the behaviour the signal exists to allow. */
  const expiring = defineSystemJob({
    name: 'test.signal-expiring',
    schema: z.object({}).loose(),
    queue: { retryLimit: 0, expireInSeconds: 1 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (_payload, ctx) => {
      const expiringSeen = note(ctx.signal);
      seen.expiring = expiringSeen;
      await untilAborted(ctx.signal);
      expiringSeen.finished = true;
    },
  });
  /** Ignores the signal and must finish even when it is aborted. */
  const quick = defineJob({
    name: 'test.signal-quick',
    schema: z.object({ workspaceId: z.uuid() }),
    queue: { retryLimit: 0, expireInSeconds: 60 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (_tx, _payload, ctx) => {
      seen.quick = note(ctx.signal);
    },
  });

  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [expiring, quick] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await worker.start();
  }, 180_000);
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  it('aborts a handler that outlives its expiry, so it does not run beside its retry', async () => {
    await worker.enqueue(expiring, {});
    await until(() => seen.expiring?.finished === true);
    expect(seen.expiring?.abortedAtStart).toBe(false);
    expect(seen.expiring?.signal?.aborted).toBe(true);
    // Handler completion precedes pg-boss persisting the expiry failure.
    await expect
      .poll(
        async () => {
          const { rows } = await t.pool.query<{ state: string }>(
            `select state from pgboss.job where name = $1`,
            [expiring.name],
          );
          return rows.map((r) => r.state);
        },
        { timeout: 20_000 },
      )
      .toEqual(['failed']);
  });

  it('reaches a tenant handler unaborted, and a handler that ignores it completes', async () => {
    await worker.enqueue(quick, { workspaceId });
    await until(() => seen.quick !== undefined);
    expect(seen.quick?.signal).toBeInstanceOf(AbortSignal);
    expect(seen.quick?.abortedAtStart).toBe(false);
  });
});

const untilAbortedSignal = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) =>
    signal?.addEventListener('abort', () => resolve(), { once: true }),
  );

describe.skipIf(databaseUrl() === null)('stopping the worker', () => {
  let t: TestDatabase;
  let first: Worker | undefined;
  let second: Worker | undefined;
  const runs: { aborted: boolean }[] = [];
  let finished = false;
  beforeAll(async () => {
    t = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await first?.stop();
    await second?.stop();
    await t?.close();
  });
  /** Defers on abort, as a piece job does: re-sends itself and returns successfully. */
  const deferring: JobDefinition<Record<string, unknown>> = defineSystemJob({
    name: 'test.signal-shutdown',
    schema: z.object({}).loose(),
    queue: { retryLimit: 0, expireInSeconds: 600 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (_payload, ctx) => {
      if (runs.length > 0) {
        runs.push({ aborted: ctx.signal?.aborted === true });
        finished = true;
        return;
      }
      runs.push({ aborted: false });
      await new Promise<void>((resolve) =>
        ctx.signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
      runs[0] = { aborted: true };
      await ctx.enqueue(deferring, {});
    },
  });
  let held: { aborted: boolean } | undefined;
  const holding = defineSystemJob({
    name: 'test.signal-held',
    schema: z.object({}).loose(),
    queue: { retryLimit: 0, expireInSeconds: 600 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (_payload, ctx) => {
      held = { aborted: false };
      await untilAbortedSignal(ctx.signal);
      held = { aborted: true };
    },
  });
  const start = async () => {
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [deferring, holding] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await worker.start();
    return worker;
  };

  it('aborts a running handler at once, and its work comes back after the restart', async () => {
    first = await start();
    await first.enqueue(deferring, {});
    await until(() => runs.length === 1);
    const stopping = Date.now();
    await first.stop();
    // Far inside pg-boss's own 30-second grace, which is when it would abort by itself.
    expect(Date.now() - stopping).toBeLessThan(10_000);
    expect(runs[0]?.aborted).toBe(true);
    const { rows } = await t.pool.query<{ state: string }>(
      `select state from pgboss.job where name = $1 order by created_on`,
      [deferring.name],
    );
    // Not failed: the deferral was accepted while stopping, and no retry was spent.
    expect(rows.map((r) => r.state)).toEqual(['completed', 'created']);
    second = await start();
    await until(() => finished);
    expect(runs[1]?.aborted).toBe(false);
  });

  it('can fire the signal before the process is ready to stop polling', async () => {
    if (!second) throw new Error('needs the restarted worker');
    await second.enqueue(holding, {});
    await until(() => held !== undefined);
    second.beginStop();
    await until(() => held?.aborted === true);
  });
});

describe.skipIf(databaseUrl() === null)('the worker stop signal over many jobs', () => {
  let t: TestDatabase;
  let worker: Worker | undefined;
  let release: () => void = () => {};
  let started = 0;
  let finished = 0;
  const job = defineSystemJob({
    name: 'test.signal-many',
    schema: z.object({ hold: z.boolean() }),
    queue: { retryLimit: 0, expireInSeconds: 60 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1, batchSize: 5 },
    run: async (payload, ctx) => {
      started++;
      if (payload.hold) await new Promise<void>((resolve) => (release = resolve));
      expect(ctx.signal?.aborted).toBe(false);
      finished++;
    },
  });
  beforeAll(async () => {
    t = await freshDatabase();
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

  it('holds one listener for each running handler and none once it has finished', async () => {
    const stopSignal = worker?.stopSignal as AbortSignal;
    await worker?.enqueue(job, { hold: true });
    await until(() => started === 1);
    expect(getEventListeners(stopSignal, 'abort')).toHaveLength(1);
    release();
    await until(() => finished === 1);
    const jobs = 25;
    for (let n = 0; n < jobs; n++) await worker?.enqueue(job, { hold: false });
    await until(() => finished === 1 + jobs, 30_000);
    await until(() => getEventListeners(stopSignal, 'abort').length === 0);
    expect(stopSignal.aborted).toBe(false);
  }, 60_000);
});
