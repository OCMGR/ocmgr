import { randomUUID } from 'node:crypto';
import { type Connector, ConnectorRateLimitError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { BackfillRequest, backfillPageJob } from '@ocmgr/engine';
import { type JobContext, workerIsLive } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { buildWorker, submitBackfill } from '../src/worker.js';

describe.skipIf(databaseUrl() === null)('queued backfill pages', () => {
  let t: TestDatabase;
  let ws: string;
  const reads: number[] = [];
  const connector: Connector = {
    name: 'github',
    source: 'github',
    configSchema: z.record(z.string(), z.unknown()),
    cursorSchema: z.number().int().min(0),
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    verify: async () => ({ ok: true, message: 'ok', details: {} }),
    discover: async () => ({}),
    backfill: async (ctx, cursor) => {
      const page = (cursor as number | null) ?? 0;
      reads.push(page);
      return {
        fragments: [
          {
            source: 'github',
            externalId: `person-${page}`,
            field: 'name',
            value: `Person ${page}`,
            verified: false,
            observedAt: '2026-09-10T00:00:00.000Z',
            connectionId: ctx.connectionId,
            ingestRunId: ctx.ingestRunId,
          },
        ],
        activities: [],
        nextCursor: page < 2 ? page + 1 : null,
        stats: {},
      };
    },
  };
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });
  async function connection() {
    return t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'fixture' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
  }
  it('validates no-worker requests and dry-run without opening a queue', async () => {
    const id = await connection();
    const opts = { db: t.db, connectionString: t.url, ops: t.pool, workspaceId: ws, input: { id } };
    expect(await submitBackfill(opts)).toMatchObject({ status: 'no_worker' });
    expect(await submitBackfill({ ...opts, dryRun: true })).toEqual({
      status: 'dry_run',
      connection_id: id,
    });
    await expect(submitBackfill({ ...opts, input: { id: randomUUID() } })).rejects.toThrow(
      'not found',
    );
    await expect(
      submitBackfill({ ...opts, input: { id, cursor: { invalid: true } } }),
    ).rejects.toThrow();
    expect(BackfillRequest.safeParse({ id, pages: 0 }).success).toBe(false);
    const installed = await t.pool.query("select to_regclass('pgboss.job') as installed");
    expect(installed.rows[0].installed).toBeNull();
  });
  it('recovers a committed page without fetching it or moving its cursor again', async () => {
    reads.length = 0;
    const id = await connection();
    const enqueue = vi
      .fn()
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValue(randomUUID());
    const onIdentities = vi.fn().mockResolvedValue(undefined);
    const job = backfillPageJob({
      connectorFor: () => connector,
      credentialsFor: () => ({}),
      onIdentities,
    });
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: job.name,
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    const payload = { workspaceId: ws, connectionId: id, pages: 2, deferrals: 0 };
    await expect(job.run(payload, ctx)).rejects.toThrow('queue unavailable');
    const firstChild = enqueue.mock.calls[0]?.[2]?.id;
    await job.run(payload, ctx);
    expect(reads).toEqual([0]);
    expect(onIdentities).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]?.[2]?.id).toBe(firstChild);
    const runs = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, id)),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('succeeded');
    expect(runs[0]?.pageCheckpoint?.nextCursor).toBe(1);
    expect(enqueue.mock.calls[1]?.[1]).toMatchObject({ cursor: 1, pages: 1 });
  });
  it('reschedules rate limits with the provider delay and no page receipt', async () => {
    const id = await connection();
    const enqueue = vi.fn().mockResolvedValue(randomUUID());
    const job = backfillPageJob({
      connectorFor: () => ({
        ...connector,
        backfill: async () => {
          throw new ConnectorRateLimitError(120);
        },
      }),
      credentialsFor: () => ({}),
    });
    const now = new Date('2026-09-10T00:00:00Z');
    await job.run(
      { workspaceId: ws, connectionId: id, deferrals: 0 },
      {
        db: t.db,
        jobId: randomUUID(),
        jobName: job.name,
        now: () => now,
        log: () => {},
        enqueue,
      },
    );
    expect(enqueue.mock.calls[0]?.[1]).toMatchObject({ deferrals: 1 });
    expect(enqueue.mock.calls[0]?.[2]?.startAfter).toEqual(new Date(now.getTime() + 120_000));
    const runs = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, id)),
    );
    expect(runs[0]?.queuedPageId).toBeNull();
  });
  it('cannot fetch another tenant connection', async () => {
    const other = await seedWorkspace(t.system);
    const id = await t.db.tenant(other, (tx) => seedConnection(tx));
    const fetchPage = vi.fn(connector.backfill);
    const job = backfillPageJob({
      connectorFor: () => ({ ...connector, backfill: fetchPage }),
      credentialsFor: () => ({}),
    });
    await expect(
      job.run(
        { workspaceId: ws, connectionId: id, deferrals: 0 },
        {
          db: t.db,
          jobId: randomUUID(),
          jobName: job.name,
          now: () => new Date(),
          log: () => {},
          enqueue: vi.fn(),
        },
      ),
    ).rejects.toThrow('not found');
    expect(fetchPage).not.toHaveBeenCalled();
  });
  it('the real worker ingests only the requested pages and resumes later', async () => {
    reads.length = 0;
    const id = await connection();
    const handles = buildWorker({
      db: t.db,
      connectionString: t.url,
      work: true,
      env: { OCMGR_WORKSPACE: ws },
      pollingIntervalSeconds: 0.5,
      connectorFor: () => connector,
    });
    try {
      await handles.worker.start();
      await handles.worker.boss.send('system.canary', {});
      await vi.waitFor(async () => expect(await workerIsLive(t.pool)).toBe(true), {
        timeout: 30_000,
        interval: 100,
      });
      const submitted = await submitBackfill({
        db: t.db,
        connectionString: t.url,
        ops: t.pool,
        workspaceId: ws,
        input: { id, pages: 2 },
      });
      expect(submitted).toMatchObject({ status: 'enqueued', job_id: expect.any(String) });
      await vi.waitFor(
        async () => {
          const runs = await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, id)),
          );
          expect(runs.filter((r) => r.pageCheckpoint !== null)).toHaveLength(2);
        },
        { timeout: 30_000, interval: 100 },
      );
      expect(reads).toEqual([0, 1]);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      expect(row?.backfillCursor).toBe(2);
      await handles.worker.enqueue(handles.backfill, {
        workspaceId: ws,
        connectionId: id,
        pages: 1,
        deferrals: 0,
      });
      await vi.waitFor(
        async () => {
          const [updated] = await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
          );
          expect(updated?.backfillCursor).toBeNull();
        },
        { timeout: 30_000, interval: 100 },
      );
      expect(reads).toEqual([0, 1, 2]);
    } finally {
      await handles.worker.stop();
    }
  }, 90_000);
});
