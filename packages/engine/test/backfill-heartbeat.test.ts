import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createWorker, type JobDefinition } from '@ocmgr/jobs';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { createConnection, prepareConnectionCreate } from '../src/connections.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe.skipIf(databaseUrl() === null)('backfill page heartbeat takeover', () => {
  it.each(['ingest.backfill_page', 'piece.backfill'])(
    '%s rejects the old provider response and preserves the replacement receipt',
    async (name) => {
      const t = await freshDatabase();
      const workspaceId = await seedWorkspace(t.system);
      const paused = gate();
      let reads = 0;
      const log = vi.fn();
      const connector: Connector = {
        name: 'generic',
        source: 'generic',
        setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
        configSchema: z.object({}),
        cursorSchema: z.unknown(),
        verify: async () => ({ ok: true, message: 'fixture', details: {} }),
        discover: async () => ({}),
        backfill: async (ctx) => {
          const attempt = ++reads;
          if (attempt === 1) await paused.wait;
          return {
            fragments: [
              {
                connectionId: ctx.connectionId,
                ingestRunId: ctx.ingestRunId,
                source: 'generic',
                externalId: 'person',
                field: 'name',
                value: attempt === 1 ? 'Stale result' : 'Current result',
                verified: false,
                observedAt: '2026-12-01T00:00:00Z',
              },
            ],
            activities: [],
            nextCursor: null,
            stats: {},
          };
        },
      };
      const input = await prepareConnectionCreate({ kind: 'generic', config: {} }, connector);
      const connection = await t.db.tenant(workspaceId, (tx) =>
        createConnection(tx, input, connector),
      );
      const definition = backfillPageJob({
        name,
        connectorFor: () => connector,
        credentialsFor: () => ({}),
      });
      const { retryDelayMax: _retryDelayMax, ...queue } = definition.queue ?? {};
      const job = {
        ...definition,
        queue: {
          ...queue,
          heartbeatSeconds: 10,
          retryDelay: 0,
          retryBackoff: false,
        },
        work: { ...definition.work, localConcurrency: 1 },
      };
      // Keep pg-boss's legal minimum heartbeat, but use a one-second monitor and
      // no retry delay so the regression takes seconds, not the production lease.
      const options = {
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
        pollingIntervalSeconds: 0.5,
        backfillHeartbeatMonitorSeconds: 1,
        log,
      };
      const sender = createWorker({ ...options, work: false });
      const a = createWorker(options),
        b = createWorker(options);
      const adapter = a.boss.getDb(),
        execute = adapter.executeSql.bind(adapter);
      vi.spyOn(adapter, 'executeSql').mockImplementation((text, values) =>
        text.includes('SET heartbeat_on = clock_timestamp()')
          ? Promise.resolve({ rows: [{ count: '1' }] })
          : execute(text, values),
      );
      const snapshot = () =>
        t.db.tenant(workspaceId, async (tx) => ({
          observations: await tx.select().from(schema.observations),
          connections: await tx.select().from(schema.connections),
          runs: await tx.select().from(schema.ingestRuns),
          inbound: await tx.select().from(schema.inboundEvents),
        }));
      try {
        await sender.start();
        const id = await sender.enqueue(job, {
          workspaceId,
          connectionId: connection.id,
          deferrals: 0,
        });
        if (!id) throw new Error('missing page');
        await a.start();
        await expect.poll(() => reads).toBe(1);
        const diedAt = Date.now();
        await b.start();
        await expect
          .poll(async () => (await sender.boss.findJobs(name, { id }))[0]?.state, {
            timeout: 20_000,
          })
          .toBe('completed');
        expect(Date.now() - diedAt).toBeLessThan(20_000);
        expect(reads).toBe(2);
        const saved = await snapshot();
        expect(saved.observations).toHaveLength(1);
        expect(saved.observations[0]?.value).toBe('Current result');
        expect(saved.connections[0]?.backfillCursor).toBeNull();
        expect(saved.runs.filter((run) => run.queuedPageId === id)).toHaveLength(1);
        expect(saved.runs.find((run) => run.queuedPageId === id)?.status).toBe('succeeded');
        paused.release();
        await expect
          .poll(() =>
            log.mock.calls.some(([message]) => message === 'jobs: stale backfill attempt refused'),
          )
          .toBe(true);
        await a.stop();
        expect(await snapshot()).toEqual(saved);
        expect((await sender.boss.findJobs(name, { id }))[0]).toMatchObject({
          state: 'completed',
          retryCount: 1,
        });
      } finally {
        paused.release();
        await a.stop();
        await b.stop();
        await sender.stop();
        await t.close();
      }
    },
  );
});
