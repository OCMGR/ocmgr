import { randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { CANARY_STALE_SECONDS, queueSnapshot, workerIsLive } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { buildWorker, createIngestRouter, submitBackfill, submitInbound } from '../src/worker.js';

const canaries = { core: 'system.canary', pieces: 'piece.canary' } as const;

// Real buildWorker/pg-boss consumers, only the provider request is replaced.
const connector: Connector = {
  name: 'fixture',
  source: 'generic',
  configSchema: z.record(z.string(), z.unknown()),
  cursorSchema: z.unknown(),
  setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
  verify: async () => ({ ok: true, message: 'ok', details: {} }),
  discover: async () => ({}),
  backfill: async () => ({ fragments: [], activities: [], nextCursor: null, stats: {} }),
};

describe.skipIf(databaseUrl() === null)('partition canaries', () => {
  it('retires pending billing jobs and their schedules on core worker startup only', async () => {
    const t = await freshDatabase();
    const opts = { db: t.db, connectionString: t.url, env: {} };
    const names = ['usage.sync', 'billing.reconcile'];
    const producer = buildWorker({ ...opts, work: false }).worker;
    try {
      await producer.start();
      for (const name of names) {
        await producer.boss.createQueue(name);
        await producer.boss.schedule(name, '0 0 1 1 *', {});
        await producer.boss.send(name, {});
      }
      for (const queues of ['all', 'pieces', 'core'] as const) {
        const worker = buildWorker({ ...opts, work: queues !== 'all', queues }).worker;
        try {
          await worker.start();
          const schedules = (await producer.boss.getSchedules()).map((s) => s.name);
          for (const name of names) {
            expect(schedules.includes(name)).toBe(queues !== 'core');
            expect((await producer.boss.getQueue(name)) === null).toBe(queues === 'core');
          }
          const jobs = await t.pool.query(
            'select name from pgboss.job where name = any($1::text[])',
            [names],
          );
          expect(jobs.rows).toHaveLength(queues === 'core' ? 0 : 2);
        } finally {
          await worker.stop();
        }
      }
    } finally {
      await producer.stop();
      await t.close();
    }
  });

  it.each(['core', 'pieces', 'all'] as const)(
    '%s workers admit only backfills whose partition has completed a canary',
    async (queues) => {
      const t = await freshDatabase();
      const ws = await seedWorkspace(t.system);
      const ids = await t.db.tenant(ws, async (tx) => {
        const core = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ config: { org: 'fixture' } })
          .where(eq(schema.connections.id, core));
        const pieces = await seedConnection(tx, 'generic');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'piece:hubspot' } })
          .where(eq(schema.connections.id, pieces));
        return { core, pieces };
      });
      const opts = { db: t.db, connectionString: t.url, ops: t.pool, workspaceId: ws };
      const producer = buildWorker({ ...opts, work: false, env: {} });
      const handles = buildWorker({
        ...opts,
        queues,
        work: true,
        env: { OCMGR_WORKSPACE: ws },
        pollingIntervalSeconds: 0.5,
        connectorFor: () => connector,
      });
      try {
        // Missing schema and queue creation are not evidence of a worker.
        for (const id of Object.values(ids)) {
          expect(await submitBackfill({ ...opts, input: { id } })).toMatchObject({
            status: 'no_worker',
          });
        }
        await producer.worker.start();
        expect(await producer.worker.boss.getSchedules()).toEqual([]);
        expect(await queueSnapshot(t.pool)).toMatchObject({ status: 'ok', canaryAgeSeconds: null });
        for (const partition of ['core', 'pieces'] as const) {
          expect(await workerIsLive(t.pool, { partition })).toBe(false);
          expect(await submitBackfill({ ...opts, input: { id: ids[partition] } })).toMatchObject({
            status: 'no_worker',
          });
        }
        // Pending jobs sent by an enqueue-only handle must not manufacture liveness.
        await producer.worker.boss.send(canaries.core, {});
        await producer.worker.boss.send(canaries.pieces, {});
        expect(await workerIsLive(t.pool, { partition: 'core' })).toBe(false);
        expect(await workerIsLive(t.pool, { partition: 'pieces' })).toBe(false);

        await handles.worker.start();
        const schedules = (await handles.worker.boss.getSchedules()).map((s) => s.name);
        for (const partition of ['core', 'pieces'] as const) {
          const consumed = queues === 'all' || queues === partition;
          expect(schedules.includes(canaries[partition])).toBe(consumed);
          // Keep the test independent of the wall-clock cron boundary.
          if (consumed) await handles.worker.boss.unschedule(canaries[partition]);
          if (consumed) {
            await vi.waitFor(
              async () => {
                expect(await workerIsLive(t.pool, { partition })).toBe(true);
              },
              { timeout: 30_000, interval: 100 },
            );
          } else {
            expect(await workerIsLive(t.pool, { partition })).toBe(false);
          }
          const submitted = await submitBackfill({
            ...opts,
            input: { id: ids[partition], pages: 1 },
          });
          expect(submitted.status).toBe(consumed ? 'enqueued' : 'no_worker');
          if (!consumed) {
            expect(submitted.hint).toContain(`--queues ${partition}`);
            const queued = await t.pool.query(
              'select count(*)::int as n from pgboss.job where name = $1',
              [partition === 'pieces' ? 'piece.backfill' : 'ingest.backfill_page'],
            );
            expect(queued.rows[0]?.n).toBe(0);
          }
          if (submitted.job_id) {
            await vi.waitFor(
              async () => {
                const job = await handles.worker.boss.getJobById(
                  partition === 'pieces' ? 'piece.backfill' : 'ingest.backfill_page',
                  submitted.job_id as string,
                );
                expect(job?.state).toBe('completed');
              },
              { timeout: 30_000, interval: 100 },
            );
          }
        }
        // The two other liveness readers send to core, never to the pieces partition.
        if (queues === 'pieces') {
          const router = createIngestRouter(opts);
          try {
            await router.onIdentities([randomUUID()]);
            await router.onRunComplete(ids.core);
            expect(router.enqueued).toBe(0);
          } finally {
            await router.close();
          }
          await submitInbound({ ...opts, id: randomUUID() });
          const pending = await t.pool.query(
            "select count(*)::int as n from pgboss.job where name = 'ingest.inbound'",
          );
          expect(pending.rows[0]?.n).toBe(0);
        }
        await handles.worker.stop();
        // Age actual completed rows; no fabricated completion and no real 15-minute wait.
        for (const partition of ['core', 'pieces'] as const) {
          if (queues !== 'all' && queues !== partition) continue;
          expect(await workerIsLive(t.pool, { partition })).toBe(true);
          const client = await t.pool.connect();
          try {
            // A transaction fixes now() so the inclusive threshold is exact.
            await client.query('begin');
            for (const seconds of [CANARY_STALE_SECONDS, CANARY_STALE_SECONDS + 1]) {
              await client.query(
                "update pgboss.job set completed_on = now() - ($2 * interval '1 second') where name = $1 and state = 'completed'",
                [canaries[partition], seconds],
              );
              expect(await workerIsLive(client, { partition })).toBe(
                seconds === CANARY_STALE_SECONDS,
              );
            }
            await client.query('commit');
          } finally {
            await client.query('rollback');
            client.release();
          }
          expect(await workerIsLive(t.pool, { partition })).toBe(false);
          expect(await submitBackfill({ ...opts, input: { id: ids[partition] } })).toMatchObject({
            status: 'no_worker',
          });
          const snapshot = await queueSnapshot(t.pool);
          expect(snapshot.status).toBe('queue_stuck');
          expect(snapshot.reasons).toEqual(
            expect.arrayContaining([
              expect.stringMatching(
                partition === 'pieces' ? /^pieces canary last ran / : /^canary last ran /,
              ),
            ]),
          );
          if (queues === 'all' && partition === 'core') {
            expect(await workerIsLive(t.pool, { partition: 'pieces' })).toBe(true);
          }
        }
      } finally {
        await handles.worker.stop();
        await producer.worker.stop();
        await t.close();
      }
    },
    120_000,
  );
});
