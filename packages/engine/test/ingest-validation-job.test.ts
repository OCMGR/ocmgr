import { genericConnector, mapGenericPayload } from '@ocmgr/connector-generic';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createWorker, DEAD_LETTER_QUEUE, type JobDefinition, type Worker } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { failureSummary, isPermanentJobError } from '../src/errors.js';
import { getInbound, pendingInbound, recordInbound } from '../src/inbound.js';
import { inboundJobs } from '../src/inbound-jobs.js';

describe.skipIf(databaseUrl() === null)('permanent ingest validation jobs', () => {
  let t: TestDatabase;
  let worker: Worker;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
  });

  it('dead-letters malformed webhook, retained push and backfill records on their first attempt', async () => {
    const payloads = new Map<string, unknown>();
    const connector = {
      ...genericConnector,
      async backfill(ctx) {
        return { ...mapGenericPayload(ctx, payloads.get(ctx.connectionId)), nextCursor: null };
      },
    } satisfies typeof genericConnector;
    const dispatch = vi.fn();
    const inbound = inboundJobs({ dispatch }).process;
    const backfill = backfillPageJob({
      connectorFor: () => connector as unknown as Connector,
      credentialsFor: () => ({}),
    });
    const attempts = new Map<string, number>();
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [inbound, backfill] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
      isPermanent: isPermanentJobError,
      describeFailure: (error) => {
        const { message, ...fields } = failureSummary(error);
        return { message, fields };
      },
      onFailure: async (_error, context) => {
        attempts.set(context.jobId, (attempts.get(context.jobId) ?? 0) + 1);
      },
    });
    await worker.start();
    const expected: {
      jobId: string;
      workspaceId: string;
      connectionId: string;
      inboundId?: string;
      message: string;
    }[] = [];
    for (const [payload, message] of [
      [{ users: [42] }, 'JSON stream contains a non-object record'],
      [
        {
          activities: [
            {
              id: 'event',
              userId: 'private-actor',
              type: 'message',
              occurredAt: 'invalid',
            },
          ],
        },
        'JSON activity needs an actor, type and valid timestamp',
      ],
    ] as const) {
      for (const path of ['webhook', 'push', 'backfill'] as const) {
        const workspaceId = await seedWorkspace(t.system);
        const connectionId = await t.db.tenant(workspaceId, (tx) => seedConnection(tx, 'generic'));
        if (path === 'backfill') {
          payloads.set(connectionId, payload);
          const jobId = await worker.enqueue(backfill, { workspaceId, connectionId, deferrals: 0 });
          if (!jobId) throw new Error('Missing backfill job');
          expected.push({ jobId, workspaceId, connectionId, message });
        } else {
          // Push validates at intake too. Exercise an already retained receipt,
          // which may become unmappable after its connection mapping changes.
          const receipt = await t.db.tenant(workspaceId, (tx) =>
            recordInbound(tx, {
              connectionId,
              verified: true,
              adapter: path === 'webhook' ? 'connector' : 'push',
              raw: Buffer.from(JSON.stringify(payload)),
            }),
          );
          const jobId = await worker.enqueue(inbound, {
            workspaceId,
            id: receipt.inbound_event_id,
          });
          if (!jobId) throw new Error('Missing inbound job');
          expected.push({
            jobId,
            workspaceId,
            connectionId,
            inboundId: receipt.inbound_event_id,
            message,
          });
        }
      }
    }
    const deadline = Date.now() + 30_000;
    while ((await worker.boss.findJobs(DEAD_LETTER_QUEUE)).length < expected.length) {
      if (Date.now() > deadline) throw new Error('Validation failures did not dead-letter');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(await worker.boss.findJobs(DEAD_LETTER_QUEUE)).toHaveLength(expected.length);
    expect(dispatch).not.toHaveBeenCalled();
    for (const row of expected) {
      expect(attempts.get(row.jobId)).toBe(1);
      const original = await t.superuser.query(
        'select state, retry_count, output from pgboss.job where id = $1',
        [row.jobId],
      );
      expect(original.rows).toHaveLength(1);
      expect(original.rows[0]).toMatchObject({
        state: 'failed',
        retry_count: 0,
        output: { reason: 'permanent', code: 'USAGE', message: row.message },
      });
      expect(JSON.stringify(original.rows)).not.toContain('private-actor');
      await t.db.tenant(row.workspaceId, async (tx) => {
        expect(await tx.select().from(schema.observations)).toHaveLength(0);
        expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
        if (row.inboundId) {
          expect(await getInbound(tx, row.inboundId)).toMatchObject({
            status: 'failed',
            error: row.message,
            nextAttemptAt: null,
          });
        } else {
          const runs = await tx
            .select()
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.connectionId, row.connectionId));
          expect(runs).toHaveLength(1);
          expect(runs[0]).toMatchObject({ status: 'failed', error: row.message });
        }
      });
    }
    const pending = await t.db.sweeper((tx) => pendingInbound(tx));
    for (const row of expected) {
      if (row.inboundId) expect(pending.some((item) => item.id === row.inboundId)).toBe(false);
    }
  });
});
