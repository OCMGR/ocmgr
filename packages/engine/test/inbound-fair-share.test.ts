import { createWorker, type JobContext, type JobDefinition, type Worker } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createInboundFairShare } from '../../jobs/src/inbound-fair-share.js';
import { inboundJobGroups, recordInbound } from '../src/inbound.js';
import { inboundJobs } from '../src/inbound-jobs.js';

describe.skipIf(databaseUrl() === null)('inbound workspace fair share with real receipts', () => {
  let t: TestDatabase;
  let worker: Worker;
  const dispatched: string[] = [];
  const jobs = inboundJobs({
    dispatch: async (ctx) => {
      dispatched.push(ctx.jobId);
    },
  });
  beforeAll(async () => {
    t = await freshDatabase();
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [jobs.process, jobs.sweep] as unknown as JobDefinition<never>[],
      work: false,
    });
    await worker.start();
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  it('processes a small tenant within two eight-fetch cycles while a 200-receipt import drains, retaining groups and idempotency', async () => {
    const big = await seedWorkspace(t.system);
    const small = await seedWorkspace(t.system);
    const receipts = new Map<string, string[]>();
    for (const [workspaceId, count] of [
      [big, 200],
      [small, 4],
    ] as const) {
      const groups = await t.db.tenant(workspaceId, async (tx) => {
        const connectionId = await seedConnection(tx, 'generic');
        const ids: string[] = [];
        for (let n = 0; n < count; n++) {
          const receipt = await recordInbound(tx, {
            connectionId,
            verified: true,
            providerEventId: `fair-${n}`,
            raw: Buffer.from(
              JSON.stringify({ users: [{ id: `subject-${n % 16}`, name: `Subject ${n % 16}` }] }),
            ),
          });
          ids.push(receipt.inbound_event_id);
        }
        receipts.set(workspaceId, ids);
        return inboundJobGroups(tx, ids);
      });
      for (const { id, groupId } of groups) {
        const options = groupId ? { group: { id: groupId } } : {};
        expect(await worker.enqueue(jobs.process, { workspaceId, id }, options)).not.toBeNull();
        expect(await worker.enqueue(jobs.process, { workspaceId, id }, options)).toBeNull();
      }
    }
    const admission = createInboundFairShare(worker.boss, 'pgboss', 8, 0);
    const done = new Set<string>();
    const completedAt = new Map<string, number>();
    type Payload = { workspaceId: string; id: string };
    for (let cycle = 1; cycle <= 80 && done.size < 204; cycle++) {
      const admitted: {
        row: Awaited<ReturnType<typeof worker.boss.fetch<Payload>>>[number];
        release: () => void;
      }[] = [];
      for (let slot = 0; slot < 8; slot++) {
        const [claimed] = await admission.fetch({ groupConcurrency: 1 });
        const row = claimed as
          | Awaited<ReturnType<typeof worker.boss.fetch<Payload>>>[number]
          | undefined;
        if (!row) break;
        admitted.push({ row, release: () => admission.release(row.id) });
      }
      // Group serialization still applies to the whole active batch, across
      // distinct subjects on the same connection and repeated subjects.
      expect(admitted.every(({ row }) => !!row.groupId)).toBe(true);
      expect(new Set(admitted.map(({ row }) => row.groupId)).size).toBe(admitted.length);
      if (cycle === 1) {
        expect(admitted.filter(({ row }) => row.data.workspaceId === big)).toHaveLength(4);
        expect(admitted.some(({ row }) => row.data.workspaceId === small)).toBe(true);
      }
      for (const { row, release } of admitted) {
        try {
          const ctx: JobContext = {
            db: t.db,
            jobId: row.data.id,
            jobName: jobs.process.name,
            ...(row.groupId ? { groupId: row.groupId } : {}),
            now: () => new Date(),
            log: () => {},
            enqueue: worker.enqueue,
            ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
          };
          await jobs.process.run(row.data, ctx);
          done.add(row.data.id);
          completedAt.set(row.data.id, cycle);
          await worker.boss.complete(jobs.process.name, row.id);
        } finally {
          release();
        }
      }
      if (cycle === 2) {
        expect(receipts.get(small)?.every((id) => done.has(id))).toBe(true);
        expect(done.size).toBeLessThan(200);
      }
    }
    expect(done.size).toBe(204);
    expect(dispatched).toHaveLength(204);
    expect(new Set(dispatched).size).toBe(204);
    expect(
      Math.max(...(receipts.get(small) ?? []).map((id) => completedAt.get(id) ?? Infinity)),
    ).toBeLessThanOrEqual(2);
    // Replaying completed jobs does not repeat effects: the receipt, rather
    // than the queue copy, owns completion.
    const id = receipts.get(small)?.[0];
    if (!id) throw new Error('missing receipt');
    await jobs.process.run(
      { workspaceId: small, id },
      {
        db: t.db,
        jobId: id,
        jobName: jobs.process.name,
        now: () => new Date(),
        log: () => {},
        enqueue: worker.enqueue,
      },
    );
    expect(dispatched).toHaveLength(204);
  });
});
