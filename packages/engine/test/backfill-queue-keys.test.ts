import { randomUUID } from 'node:crypto';
import { createWorker, type JobDefinition, retryDeadLetters } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { BackfillRequest, backfillPageJob } from '../src/backfill-jobs.js';

describe.skipIf(databaseUrl() === null)('backfill source singleton keys', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['ingest.backfill_page', 'piece.backfill'])(
    'serializes UUID spellings, retained jobs and dead-letter retries on %s',
    async (name) => {
      const job = backfillPageJob({
        name,
        connectorFor: () => undefined,
        credentialsFor: () => ({}),
      });
      const options = {
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
      };
      const sender = createWorker({ ...options, work: false });
      const worker = createWorker(options);
      const ws = randomUUID();
      const id = randomUUID();
      const canonical = { workspaceId: ws, connectionId: id, deferrals: 0 };
      const mixed = {
        workspaceId: ws.toUpperCase(),
        connectionId: BackfillRequest.parse({ id: id.toUpperCase() }).id,
        deferrals: 0,
      };
      const key = `${ws}:${id}`;
      const future = new Date(Date.now() + 86_400_000);
      const boss = sender.boss;
      try {
        await sender.start();
        // A failed job from the previous image, plus a deferred job that
        // cannot reasonably be drained as part of the worker rollout.
        const old = await boss.send(name, mixed, {
          singletonKey: key.toUpperCase(),
          retryLimit: 0,
        });
        const [running] = await boss.fetch(name);
        expect(running?.id).toBe(old);
        if (!running) throw new Error('missing old active job');
        await boss.fail(name, running.id);
        const retained = await boss.send(name, mixed, {
          singletonKey: key.toUpperCase(),
          startAfter: future,
        });
        if (!retained) throw new Error('missing retained job');
        await worker.start();
        expect((await boss.getQueue(name))?.heartbeatSeconds).toBe(30);
        await worker.stop();
        const [saved] = await boss.findJobs(name, { id: retained });
        expect(saved).toMatchObject({
          data: mixed,
          singletonKey: key,
          startAfter: future,
          state: 'created',
        });

        const first = await sender.enqueue(job, canonical);
        expect((await boss.fetch(name))[0]?.id).toBe(first);
        const second = await sender.enqueue(job, mixed);
        expect(await boss.fetch(name)).toHaveLength(0);
        const retry = await retryDeadLetters(t.pool, boss, { queue: name });
        expect(retry.retried).toBe(1);
        const retryRow = (await boss.findJobs(name, { key, queued: true })).find(
          (row) => row.id !== retained && row.id !== second,
        );
        expect(retryRow?.data).toEqual({ ...mixed, ownerJobId: old });
        if (!first || !second || !retryRow) throw new Error('missing queued pages');

        // Each page becomes eligible as soon as its predecessor settles.
        await boss.complete(name, first);
        const [next] = await boss.fetch(name);
        expect(next?.id).toBe(second);
        expect(await boss.fetch(name)).toHaveLength(0);
        await boss.complete(name, second);
        expect((await boss.fetch(name))[0]?.id).toBe(retryRow.id);
        await boss.complete(name, retryRow.id);
        expect(await boss.fetch(name)).toHaveLength(0);
      } finally {
        await worker.stop();
        await sender.stop();
      }
    },
  );
});
