import { randomUUID } from 'node:crypto';
import { type Connector, ConnectorSetupError } from '@ocmgr/core';
import { schema, type TenantDb, withJobAttempt, withoutJobAttempt } from '@ocmgr/db';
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
import { backfillPageJob } from '../src/backfill-jobs.js';
import { BackfillJobError, isPermanentJobError } from '../src/errors.js';

describe.skipIf(databaseUrl() === null)('scheduled backfill retries', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const connector: Connector = {
    name: 'generic',
    source: 'generic',
    polling: { intervalMinutes: 15, defaultEnabled: true, walk: 'incremental' },
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    configSchema: z.object({}),
    cursorSchema: z.unknown(),
    verify: vi.fn(),
    discover: vi.fn(),
    async backfill() {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    },
  };
  const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });

  it.each([
    { status: 'error', scheduled: true, retryCount: 0, permanent: true },
    { status: 'active', scheduled: true, retryCount: 0, permanent: false },
    { status: 'error', scheduled: false, retryCount: 0, permanent: false },
    { status: 'error', scheduled: true, retryCount: 1, permanent: false },
  ] as const)(
    'status=$status scheduled=$scheduled retryCount=$retryCount yields permanent=$permanent',
    async ({ status, scheduled, retryCount, permanent }) => {
      const workspaceId = await seedWorkspace(t.system);
      const connectionId = await t.db.tenant(workspaceId, async (tx) => {
        const id = await seedConnection(tx, 'generic');
        await tx.update(schema.connections).set({ status }).where(eq(schema.connections.id, id));
        return id;
      });
      // Give the handler attempt metadata without fencing tenant transactions
      // against a pg-boss row that a direct job.run() never creates.
      const db: TenantDb = {
        ...t.db,
        tenant: (ws, fn) => withoutJobAttempt(() => t.db.tenant(ws, fn)),
      };
      const jobId = randomUUID();
      const failure = await withJobAttempt(
        {
          schema: 'pgboss',
          name: job.name,
          id: jobId,
          retryCount,
          startedOn: new Date().toISOString(),
        },
        vi.fn(),
        () =>
          job.run(
            { workspaceId, connectionId, deferrals: 0, ...(scheduled && { scheduled }) },
            { db, jobId, jobName: job.name, now: () => new Date(), log: vi.fn(), enqueue: vi.fn() },
          ),
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(BackfillJobError);
      expect(failure).toMatchObject({
        permanent,
        summary: { code: 'CONNECTOR', provider_status: 403 },
      });
      expect(isPermanentJobError(failure)).toBe(permanent);
    },
  );

  it('records a source that cannot run as set up, without a retry or a dead letter', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(workspaceId, (tx) => seedConnection(tx, 'generic'));
    const unready = backfillPageJob({
      connectorFor: () => ({
        ...connector,
        async backfill() {
          throw new ConnectorSetupError('Connect the source first.', true);
        },
      }),
      credentialsFor: () => ({}),
    });
    const db: TenantDb = {
      ...t.db,
      tenant: (ws, fn) => withoutJobAttempt(() => t.db.tenant(ws, fn)),
    };
    await unready.run(
      { workspaceId, connectionId, deferrals: 0, scheduled: true },
      {
        db,
        jobId: randomUUID(),
        jobName: unready.name,
        now: () => new Date(),
        log: vi.fn(),
        enqueue: vi.fn(),
      },
    );
    await t.db.tenant(workspaceId, async (tx) => {
      const [connection] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId));
      expect(connection?.status).toBe('error');
      const runs = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.connectionId, connectionId));
      expect(runs).toMatchObject([{ status: 'failed', error: 'Connect the source first.' }]);
    });
  });
});
