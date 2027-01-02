import { randomUUID } from 'node:crypto';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { type Connector, ConnectorCheckpointError, StalledPageError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createWorker,
  type JobContext,
  type JobDefinition,
  releaseBudgetHolds,
  retryDeadLetters,
} from '@ocmgr/jobs';
import { PIECE_BUSY_MESSAGE, PIECE_JOB_ADMISSION_MS, PieceCapacityError } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BUDGET_KEY } from '../../connectors/circle/src/config.js';
import { createCircleConnector } from '../../connectors/circle/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { BackfillNotEligible, runBackfill } from '../src/backfill.js';
import { BackfillPagePayload, backfillPageJob, validateBackfill } from '../src/backfill-jobs.js';
import { listConnectionRuns } from '../src/connection-reads.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { ConnectionNeedsReconnectError } from '../src/errors.js';
import { createRoutingRule, createTag, evaluateActivity, tagActivity } from '../src/index.js';
import { ERROR_POLL_INTERVAL_MS, pieceJobs } from '../src/piece-jobs.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { lastCompletedIngestAt } from '../src/runs.js';
import { setupStatus } from '../src/setup.js';
import { sourceHealth } from '../src/source-health.js';
import { listConnections } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('native sync checkpoints', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  function fixture(): Connector {
    return {
      name: 'gradual',
      source: 'gradual',
      durableState: true,
      polling: { intervalMinutes: 15, defaultEnabled: true, walk: 'incremental' },
      identityScopeKeys: ['baseUrl'],
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.object({ enabled: z.boolean().default(true) }),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (ctx) => ({
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: {},
        pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
      }),
    };
  }
  it.each(['ingest.backfill_page', 'piece.backfill'])(
    'recovers the committed receipt and the same continuation across repeated operator retries on %s',
    async (name) => {
      const ws = await seedWorkspace(t.system);
      const reads: unknown[] = [];
      const connector: Connector = {
        ...fixture(),
        backfill: async (ctx, cursor) => {
          reads.push(cursor);
          const first = cursor === 'first';
          return {
            fragments: [],
            activities: [
              {
                source: 'gradual',
                connectionId: ctx.connectionId,
                externalId: first ? 'first-post' : 'second-post',
                identityExternalId: 'author',
                type: 'post',
                occurredAt: ctx.now(),
                payload: {},
              },
            ],
            nextCursor: first ? 'second' : null,
            stats: {},
          };
        },
      };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      let routeOffline = true;
      const dispatched: string[][] = [];
      const matched: string[][] = [];
      const job = backfillPageJob({
        name,
        connectorFor: () => connector,
        credentialsFor: () => ({}),
        onActivityEvents: async (_ctx, _ws, ids) => {
          if (routeOffline) throw new Error('routing queue unavailable');
          dispatched.push([...ids]);
        },
        onIdentities: async (_ctx, _ws, ids) => {
          matched.push([...ids]);
        },
      });
      const queueSchema = 'backfill_receipt_retry';
      const sender = createWorker({
        schema: queueSchema,
        db: t.db,
        connectionString: t.url,
        work: false,
        jobs: [{ ...job, queue: { ...job.queue, retryLimit: 0 } }] as JobDefinition<never>[],
      });
      const boss = sender.boss;
      const take = async () => {
        const [row] = await boss.fetch(name);
        if (!row) throw new Error('missing backfill job');
        return row;
      };
      let loseAck = true;
      const run = (row: Awaited<ReturnType<typeof take>>) =>
        job.run(job.schema.parse(row.data), {
          db: t.db,
          jobName: name,
          jobId: row.id,
          now: () => new Date(),
          log: () => {},
          enqueue: async (child, payload, options) => {
            const id = await sender.enqueue(child, payload, options);
            if (loseAck) {
              loseAck = false;
              throw new Error('continuation acknowledgement lost');
            }
            return id;
          },
        });
      const redrive = () => retryDeadLetters(t.pool, boss, { schema: queueSchema, queue: name });
      try {
        await sender.start();
        await sender.enqueue(job, {
          workspaceId: ws.toUpperCase(),
          connectionId: connection.id.toUpperCase(),
          cursor: 'first',
          pages: 2,
          deferrals: 0,
        });
        const original = await take();
        await expect(run(original)).rejects.toThrow('routing queue unavailable');
        const [activity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
        if (!activity) throw new Error('original activity did not commit');
        await boss.fail(name, original.id);
        expect((await redrive()).retried).toBe(1);
        routeOffline = false;
        const firstRetry = await take();
        await expect(run(firstRetry)).rejects.toThrow('continuation acknowledgement lost');
        // The continuation can complete before an operator retries its parent again.
        await boss.fail(name, firstRetry.id);
        const nextPage = await take();
        await run(nextPage);
        await boss.complete(name, nextPage.id);
        expect((await redrive()).retried).toBe(1);
        const secondRetry = await take();
        await run(secondRetry);
        await boss.complete(name, secondRetry.id);
        expect(reads).toEqual(['first', 'second']);
        expect(dispatched).toEqual([[activity.id], [expect.any(String)], [activity.id]]);
        expect(matched).toEqual([[activity.identityId], [], [activity.identityId]]);
        expect(await boss.fetch(name)).toEqual([]);
        const receipts = await t.db.tenant(ws, (tx) =>
          tx.select({ page: schema.ingestRuns.queuedPageId }).from(schema.ingestRuns),
        );
        expect(receipts.map(({ page }) => page).sort()).toEqual([original.id, nextPage.id].sort());
      } finally {
        await sender.stop();
      }
    },
  );
  it('resumes a Circle page at the monthly reset even when its ordinary retries were spent', async () => {
    const ws = await seedWorkspace(t.system);
    // The injected clock must stay ahead of the wall clock: the deferred row's
    // finished_at is wall-clock time (finishIngestRun), the resumed page's is the injected time.
    let now = new Date('2099-11-03T13:45:00.750Z');
    const reads: string[] = [];
    const connector = createCircleConnector({
      fetch: async (url) => {
        reads.push(String(url));
        return Response.json({ id: 123 });
      },
    }) as unknown as Connector;
    const connection = await t.db.tenant(ws, async (tx) => {
      const row = await createConnection(
        tx,
        { kind: 'circle', config: { communityId: '123', monthlyRequestBudget: 100 } },
        connector,
      );
      await writePieceStore(tx, row.id, 0, {
        [BUDGET_KEY]: { window: '2099-11', attempts: 90, nextRequestAt: 0 },
      });
      return row;
    });
    const job = backfillPageJob({
      connectorFor: () => connector,
      credentialsFor: () => ({ token: 'test-token' }),
    });
    const retries: { payload: BackfillPagePayload; startAfter: Date }[] = [];
    const run = (payload: BackfillPagePayload) =>
      job.run(payload, {
        db: t.db,
        now: () => now,
        jobId: randomUUID(),
        enqueue: async (
          _job: unknown,
          next: BackfillPagePayload,
          { startAfter }: { startAfter: Date },
        ) => {
          retries.push({ payload: next, startAfter });
          return randomUUID();
        },
      } as never);
    await run({ workspaceId: ws, connectionId: connection.id, pages: 1, deferrals: 8 });
    expect(reads).toEqual([]);
    expect(retries).toMatchObject([
      { startAfter: new Date('2099-12-01T00:00:00Z'), payload: { deferrals: 8 } },
    ]);
    const retry = retries[0];
    if (!retry) throw new Error('Missing budget reset retry');
    now = retry.startAfter;
    await run(retry.payload);
    expect(reads).toHaveLength(1);
    expect(retries).toHaveLength(1);
    const view = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }));
    expect(view.runs[0]).toMatchObject({ status: 'succeeded', pages: 1 });
  });
  it.each([true, false])(
    'rechecks a raised Circle allowance on the same walk when automatic polling is %s',
    async (scheduled) => {
      const ws = await seedWorkspace(t.system);
      const now = new Date(Date.now() + 3_600_000);
      const reads: string[] = [];
      const source = createCircleConnector({
        fetch: async (url) => {
          reads.push(String(url));
          return Response.json({ id: 123 });
        },
      }) as unknown as Connector;
      const connection = await t.db.tenant(ws, async (tx) => {
        const row = await createConnection(
          tx,
          {
            kind: 'circle',
            config: { communityId: '123', enabled: scheduled, monthlyRequestBudget: 100 },
          },
          source,
        );
        await writePieceStore(tx, row.id, 0, {
          [BUDGET_KEY]: { window: now.toISOString().slice(0, 7), attempts: 90, nextRequestAt: 0 },
        });
        return row;
      });
      const connector: Connector = {
        ...source,
        backfill: async (ctx, cursor) => {
          if (ctx.config.monthlyRequestBudget === 100)
            await t.db.tenant(ws, (tx) =>
              updateConnection(tx, {
                connectionId: connection.id,
                config: { monthlyRequestBudget: 200 },
                connectorFor: () => source,
                now: () => now,
              }),
            );
          return source.backfill(ctx, cursor);
        },
      };
      const job = backfillPageJob({
        connectorFor: () => connector,
        credentialsFor: () => ({ token: 'test-token' }),
      });
      const pending: { payload: BackfillPagePayload; startAfter: Date }[] = [];
      const run = (payload: BackfillPagePayload) =>
        job.run(payload, {
          db: t.db,
          now: () => now,
          jobId: randomUUID(),
          releaseBudgetHolds: async (
            queue: string,
            workspace: string,
            id: string,
            allowance: number,
          ) => {
            expect([queue, workspace, id, allowance]).toEqual([job.name, ws, connection.id, 200]);
            const [child] = pending;
            if (!child) throw new Error('budget child must exist before release');
            expect(child.payload.budgetHeldAt).toBe(100);
            child.startAfter = now;
            return 1;
          },
          enqueue: async (
            _job: unknown,
            next: BackfillPagePayload,
            { startAfter }: { startAfter: Date },
          ) => {
            pending.push({ payload: next, startAfter });
            return randomUUID();
          },
        } as never);
      await run({
        workspaceId: ws,
        connectionId: connection.id,
        scheduled,
        pages: 1,
        deferrals: 8,
      });
      expect(reads).toEqual([]);
      expect(
        (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state?.nextPollAt,
      ).toEqual(now);
      expect(pending).toMatchObject([{ startAfter: now, payload: { scheduled, deferrals: 8 } }]);
      const retry = pending.shift();
      if (!retry) throw new Error('Missing retry of the edited Circle source');
      await run(retry.payload);
      expect(reads).toHaveLength(1);
      expect(pending).toEqual([]);
      expect(
        (await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }))).runs,
      ).toMatchObject([{ status: 'succeeded', pages: 1 }]);
    },
  );
  it('keeps a published budget retry when releasing held pages fails', async () => {
    const ws = await seedWorkspace(t.system);
    const now = new Date(Date.now() + 3_600_000);
    const reads: string[] = [];
    const source = createCircleConnector({
      fetch: async (url) => {
        reads.push(String(url));
        return Response.json({ id: 123 });
      },
    }) as unknown as Connector;
    const connection = await t.db.tenant(ws, async (tx) => {
      const row = await createConnection(
        tx,
        {
          kind: 'circle',
          config: { communityId: '123', enabled: true, monthlyRequestBudget: 100 },
        },
        source,
      );
      await writePieceStore(tx, row.id, 0, {
        [BUDGET_KEY]: { window: now.toISOString().slice(0, 7), attempts: 90, nextRequestAt: 0 },
      });
      return row;
    });
    const connector: Connector = {
      ...source,
      backfill: async (ctx, cursor) => {
        if (ctx.config.monthlyRequestBudget === 100)
          await t.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: connection.id,
              config: { monthlyRequestBudget: 200 },
              connectorFor: () => source,
              now: () => now,
            }),
          );
        return source.backfill(ctx, cursor);
      },
    };
    const job = backfillPageJob({
      connectorFor: () => connector,
      credentialsFor: () => ({ token: 'test-token' }),
    });
    const pending: BackfillPagePayload[] = [];
    const logged: string[] = [];
    // The child is already queued when the release fails. Failing the run and
    // retrying this page now would read the page twice.
    await expect(
      job.run(
        { workspaceId: ws, connectionId: connection.id, scheduled: true, pages: 1, deferrals: 0 },
        {
          db: t.db,
          now: () => now,
          jobId: randomUUID(),
          log: (message: string) => logged.push(message),
          releaseBudgetHolds: async () => {
            throw new Error('queue unavailable');
          },
          enqueue: async (_job: unknown, next: BackfillPagePayload) => {
            pending.push(next);
            return randomUUID();
          },
        } as never,
      ),
    ).resolves.toBeUndefined();
    expect(pending).toHaveLength(1);
    expect(logged).toContain('backfill deferral follow-up failed');
    expect(
      (await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }))).runs,
    ).toMatchObject([{ status: 'deferred' }]);
  });
  it.each([
    { enabled: false, manualPage: false },
    { enabled: true, manualPage: false },
    { enabled: false, manualPage: true },
    { enabled: true, manualPage: true },
  ])(
    'releases the original queued Circle budget hold after a later edit (polling $enabled, intervening manual page $manualPage)',
    async ({ enabled, manualPage }) => {
      const ws = await seedWorkspace(t.system);
      let now = new Date(Date.now() + 60_000);
      const source = createCircleConnector({
        fetch: async () => Response.json({ id: 123 }),
      }) as unknown as Connector;
      const connection = await t.db.tenant(ws, async (tx) => {
        const row = await createConnection(
          tx,
          {
            kind: 'circle',
            config: { communityId: '123', monthlyRequestBudget: 100, enabled },
          },
          source,
        );
        await writePieceStore(tx, row.id, 0, {
          [BUDGET_KEY]: { window: now.toISOString().slice(0, 7), attempts: 90, nextRequestAt: 0 },
        });
        return row;
      });
      const job = backfillPageJob({
        connectorFor: () => source,
        credentialsFor: () => ({ token: 'fixture' }),
      });
      const sweep = pieceJobs({
        connectorFor: () => source,
        dispatch: async () => {},
        nativeBackfill: job,
      }).sweep;
      const worker = createWorker({
        db: t.db,
        connectionString: t.url,
        work: false,
        jobs: [job] as JobDefinition<never>[],
      });
      try {
        await worker.start();
        const ctx: JobContext = {
          db: t.db,
          now: () => now,
          jobId: randomUUID(),
          jobName: job.name,
          log: () => {},
          enqueue: worker.enqueue,
          releaseBudgetHolds: (queue, workspace, id, allowance) =>
            releaseBudgetHolds(worker.boss, 'pgboss', queue, workspace, id, allowance),
        };
        const request = {
          workspaceId: ws,
          connectionId: connection.id,
          pages: 1,
          deferrals: 3,
          cursor: null,
        };
        await job.run(request, ctx);
        const ownJobs = () =>
          worker.boss.findJobs<BackfillPagePayload>(job.name, {
            key: `${ws}:${connection.id}`,
            queued: true,
          });
        const [held] = await ownJobs();
        if (!held) throw new Error('expected a budget hold');
        expect(held.data).toEqual({
          ...request,
          budgetHeldAt: 100,
          retryWalkId: ctx.jobId,
          deferredRunId: expect.any(String),
        });
        expect(held.startAfter.getTime()).toBeGreaterThan(now.getTime());
        const httpId = await worker.enqueue(
          job,
          { ...request, retryWalkId: randomUUID() },
          { startAfter: held.startAfter },
        );
        const foreign = { ...held.data, workspaceId: randomUUID() };
        const foreignId = await worker.enqueue(job, foreign, { startAfter: held.startAfter });
        const edit = (monthlyRequestBudget: number) =>
          t.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: connection.id,
              config: { monthlyRequestBudget },
              connectorFor: () => source,
              now: () => now,
            }),
          );
        await edit(100);
        expect(
          (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state
            ?.releaseBudgetHolds,
        ).toBe(false);
        const other = await worker.enqueue(
          job,
          { ...held.data, connectionId: randomUUID() },
          { startAfter: held.startAfter },
        );
        if (!other) throw new Error('expected the other source budget hold');
        await edit(200);
        await edit(200);
        const readState = async () =>
          (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state;
        if (manualPage) {
          const checked = await runBackfill(
            t.db,
            ws,
            connection.id,
            source,
            { token: 'fixture' },
            {
              pages: 1,
              now: () => now,
            },
          );
          expect(checked.pages).toBe(1);
          // The next sweep occurs after Circle's one-second request spacing.
          now = new Date(now.getTime() + 60_000);
        }
        const beforeSweep = await readState();
        expect(beforeSweep?.releaseBudgetHolds).toBe(true);
        if (manualPage) expect(beforeSweep?.nextPollAt.getTime()).toBeGreaterThan(now.getTime());
        const due = await t.db.tenant(ws, (tx) =>
          createConnection(
            tx,
            {
              kind: 'circle',
              config: { communityId: '456', monthlyRequestBudget: 100, enabled: true },
            },
            source,
          ),
        );
        await sweep.run({}, ctx);
        await sweep.run({}, ctx);
        const ordinaryPolls = await worker.boss.findJobs<BackfillPagePayload>(job.name, {
          key: `${ws}:${due.id}`,
          queued: true,
        });
        expect(ordinaryPolls.map((row) => row.data)).toMatchObject([
          { connectionId: due.id, scheduled: true },
        ]);
        const afterSweep = await readState();
        expect(afterSweep?.releaseBudgetHolds).toBe(false);
        if (manualPage) expect(afterSweep?.nextPollAt).toEqual(beforeSweep?.nextPollAt);
        const released = await ownJobs();
        expect(released).toHaveLength(2);
        expect(released.find((row) => row.id === held.id)?.data).toEqual(held.data);
        expect(released.find((row) => row.id === held.id)?.startAfter.getTime()).toBeLessThan(
          held.startAfter.getTime(),
        );
        expect(released.find((row) => row.id === httpId)?.startAfter).toEqual(held.startAfter);
        expect((await worker.boss.findJobs(job.name, { id: other }))[0]?.startAfter).toEqual(
          held.startAfter,
        );
        if (!foreignId) throw new Error('expected the foreign budget hold');
        expect((await worker.boss.findJobs(job.name, { id: foreignId }))[0]?.startAfter).toEqual(
          held.startAfter,
        );
        expect(await ctx.releaseBudgetHolds?.(job.name, ws, connection.id, 200)).toBe(0);
        // Other tests in this database may have a due source in the sweep.
        const fetched = await worker.boss.fetch<BackfillPagePayload>(job.name, { batchSize: 100 });
        const ready = fetched.find((row) => row.id === held.id);
        expect(ready?.id).toBe(held.id);
        if (!ready) throw new Error('expected the released request');
        await job.run(ready.data, { ...ctx, jobId: ready.id });
        await job.run(ready.data, { ...ctx, jobId: ready.id }); // delivery retried after committing
        await worker.boss.complete(job.name, ready.id);
        const runs = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }));
        expect(runs.runs).toHaveLength(manualPage ? 2 : 1);
        for (const run of runs.runs) expect(run).toMatchObject({ status: 'succeeded', pages: 1 });
      } finally {
        await worker.stop();
      }
    },
  );
  it('keeps a newer source wakeup while the same queued page honors its HTTP retry deadline', async () => {
    const ws = await seedWorkspace(t.system);
    const now = new Date(Date.now() + 3_600_000);
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx) => {
        await t.db.tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: ctx.connectionId,
            config: {},
            connectorFor: () => connector,
            now: () => now,
          }),
        );
        throw Object.assign(new Error('limited'), { status: 429, retryAfterSeconds: 120 });
      },
    };
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const dates: Date[] = [];
    await job.run({ workspaceId: ws, connectionId: row.id, deferrals: 0 }, {
      db: t.db,
      now: () => now,
      jobId: randomUUID(),
      enqueue: async (_job: unknown, _next: unknown, { startAfter }: { startAfter: Date }) => {
        dates.push(startAfter);
        return randomUUID();
      },
    } as never);
    expect(dates).toEqual([new Date(now.getTime() + 120_000)]);
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id))).state?.nextPollAt).toEqual(
      now,
    );
  });
  it('seeds lost Slack poll state from a completed backfill, never a live poll', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: { enabled: false } }, fixture()),
    );
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.ingestRuns).values([
        {
          connectionId: connection.id,
          kind: 'backfill',
          status: 'succeeded',
          completedIngest: true,
          startedAt: new Date('2026-09-01T00:00:00Z'),
        },
        {
          connectionId: connection.id,
          kind: 'poll',
          status: 'succeeded',
          completedIngest: true,
          startedAt: new Date('2026-09-02T00:00:00Z'),
        },
        {
          connectionId: connection.id,
          kind: 'poll',
          status: 'succeeded',
          completedIngest: true,
          startedAt: new Date('2026-09-03T00:00:00Z'),
        },
      ]);
      expect(await lastCompletedIngestAt(tx, connection.id)).toBe('2026-09-01T00:00:00.000Z');
    });
  });
  it.each(['paused', 'error'] as const)(
    'keeps explicit backfill separate from connection resume (%s)',
    async (status) => {
      const ws = await seedWorkspace(t.system);
      const connector = fixture();
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, connection.id)),
      );
      const report = await runBackfill(t.db, ws, connection.id, connector, {});
      expect(report).toMatchObject({ done: true, pages: 1 });
      const [current] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
      );
      expect(current?.status).toBe(status === 'error' ? 'active' : status);
      expect(current?.lastSuccessAt).not.toBeNull();
      expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).revision).toBe(1);
    },
  );
  it('stops an import whose source stays on one page, and lets one with new state go on', async () => {
    const ws = await seedWorkspace(t.system);
    let reads = 0;
    let counts = false;
    const connector: Connector = {
      ...fixture(),
      cursorSchema: z.object({ page: z.number() }),
      backfill: async (ctx) => {
        reads++;
        return {
          fragments: [],
          activities:
            reads === 2
              ? [
                  {
                    source: 'gradual',
                    connectionId: ctx.connectionId,
                    externalId: 'only-once',
                    identityExternalId: 'author',
                    type: 'post',
                    occurredAt: ctx.now(),
                    payload: {},
                  },
                ]
              : [],
          nextCursor: reads < 5 ? { page: 2 } : null,
          stats: {},
          pieceStore: counts ? { ...ctx.pieceStore, reads } : { ...ctx.pieceStore },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await expect(runBackfill(t.db, ws, connection.id, connector, {})).rejects.toThrow(
      'the page it was already on',
    );
    expect(reads).toBe(2);
    // The retry will not see this post again. The failed run must already have saved it.
    const [post] = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    expect(post?.externalId).toBe('only-once');
    const [current] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    expect(current?.backfillCursor).toEqual({ page: 2 });
    expect(current?.status).toBe('error');
    counts = true;
    const report = await runBackfill(t.db, ws, connection.id, connector, {});
    expect(report.done).toBe(true);
    expect(reads).toBe(5);
  });
  it('rolls back a stalled preview and dispatches a queued page without continuing it', async () => {
    const ws = await seedWorkspace(t.system);
    const cursor = { page: 2 };
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, at) => {
        throw new StalledPageError('Repeated cursor', {
          fragments: [],
          activities: [
            {
              source: 'gradual',
              connectionId: ctx.connectionId,
              externalId: 'new-post',
              identityExternalId: 'author',
              type: 'post',
              occurredAt: ctx.now(),
              payload: {},
            },
          ],
          nextCursor: at,
          stats: {},
          pieceStore: { checkedAt: ctx.now() },
        });
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const preview: number[] = [];
    await expect(
      runBackfill(
        t.db,
        ws,
        connection.id,
        connector,
        {},
        {
          dryRun: true,
          cursor,
          pages: 1,
          onPage: (page) => preview.push(page.activityEvents),
        },
      ),
    ).rejects.toThrow('Repeated cursor');
    expect(preview).toEqual([1]);
    const read = () =>
      t.db.tenant(ws, async (tx) => ({
        source: (await tx.select().from(schema.connections))[0],
        posts: await tx.select().from(schema.activityEvents),
        runs: await tx.select().from(schema.ingestRuns),
        state: await readPieceStore(tx, connection.id),
      }));
    expect(await read()).toMatchObject({
      source: { status: 'active', backfillCursor: null },
      posts: [],
      runs: [],
      state: { revision: 0 },
    });

    const dispatched: string[] = [];
    const queued: unknown[] = [];
    const job = backfillPageJob({
      connectorFor: () => connector,
      credentialsFor: () => ({}),
      onActivityEvents: async (_ctx, _ws, ids) => {
        dispatched.push(...ids);
      },
    });
    const jobId = randomUUID();
    const run = () =>
      job.run(
        { workspaceId: ws, connectionId: connection.id, cursor, deferrals: 0 },
        {
          db: t.db,
          jobId,
          jobName: job.name,
          now: () => new Date(),
          log: () => {},
          enqueue: async (_job, child) => {
            queued.push(child);
            return randomUUID();
          },
        },
      );
    await expect(run()).rejects.toMatchObject({ name: 'BackfillJobError' });
    const saved = await read();
    expect(saved).toMatchObject({
      source: { status: 'error', backfillCursor: cursor },
      posts: [{ externalId: 'new-post' }],
      runs: [{ status: 'failed', completedIngest: false, counts: { pages: 1, activityEvents: 1 } }],
      state: { revision: 1 },
    });
    expect(dispatched).toEqual([saved.posts[0]?.id]);
    // A redelivery must not find a success receipt that schedules this cursor again.
    await expect(run()).rejects.toMatchObject({ name: 'BackfillJobError' });
    expect(queued).toEqual([]);
    expect((await read()).posts).toHaveLength(1);
  });

  it('preserves pause when an explicit backfill fails', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        throw new Error('provider failure');
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, connection.id)),
    );
    await expect(runBackfill(t.db, ws, connection.id, connector, {})).rejects.toThrow(
      'provider failure',
    );
    const [current] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    expect(current?.status).toBe('paused');
  });
  it('retains the terminal checkpoint across separate sync runs and fences stale writers', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system),
      connector = fixture();
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await runBackfill(t.db, ws, connection.id, connector, {});
    await runBackfill(t.db, ws, connection.id, connector, {});
    const state = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(state).toMatchObject({ revision: 2, store: { count: 2 } });
    expect(state.state?.nextPollAt.getTime()).toBeGreaterThan(Date.now() + 14 * 60000);
    expect((await t.db.tenant(other, (tx) => readPieceStore(tx, connection.id))).store).toEqual({});
    await expect(
      t.db.tenant(ws, (tx) => writePieceStore(tx, connection.id, 1, { count: 999 })),
    ).rejects.toThrow('changed');
    await runBackfill(t.db, ws, connection.id, connector, {}, { dryRun: true });
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store).toEqual({
      count: 2,
    });
  });
  it('schedules an initial native import once and respects disabled connections', async () => {
    const ws = await seedWorkspace(t.system),
      connector = fixture();
    const enabled = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: { enabled: false } }, connector),
    );
    const enqueued: unknown[] = [];
    const nativeBackfill = { name: 'ingest.backfill_page' } as never;
    const jobs = pieceJobs({
      connectorFor: () => connector,
      dispatch: async () => {},
      nativeBackfill,
    });
    const now = new Date();
    const ctx = {
      db: t.db,
      now: () => now,
      enqueue: async (job: unknown, payload: unknown) => {
        enqueued.push({ job, payload });
        return 'queued';
      },
    } as never;
    await jobs.sweep.run({}, ctx);
    await jobs.sweep.run({}, ctx);
    expect(enqueued).toEqual([
      {
        job: nativeBackfill,
        payload: { workspaceId: ws, connectionId: enabled.id, deferrals: 0, scheduled: true },
      },
    ]);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, enabled.id)),
    );
    expect(row?.backfillCursor).toBeNull();
  });
  it('still schedules a connection in error, but every six hours instead of every poll', async () => {
    const ws = await seedWorkspace(t.system),
      connector = fixture();
    const broken = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const healthy = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'error' })
        .where(eq(schema.connections.id, broken.id)),
    );
    const enqueued: string[] = [];
    const jobs = pieceJobs({
      connectorFor: () => connector,
      dispatch: async () => {},
      nativeBackfill: { name: 'ingest.backfill_page' } as never,
    });
    let now = new Date();
    const ctx = {
      db: t.db,
      now: () => now,
      enqueue: async (_job: unknown, payload: { connectionId: string }) => {
        enqueued.push(payload.connectionId);
        return 'queued';
      },
    } as never;
    const nextPollAt = async (id: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.pieceStates).where(eq(schema.pieceStates.connectionId, id)),
        )
      )[0]?.nextPollAt.getTime();
    await jobs.sweep.run({}, ctx);
    expect(enqueued.sort()).toEqual([broken.id, healthy.id].sort());
    expect(await nextPollAt(broken.id)).toBe(now.getTime() + ERROR_POLL_INTERVAL_MS);
    expect(await nextPollAt(healthy.id)).toBeLessThan(now.getTime() + ERROR_POLL_INTERVAL_MS);
    // A day of sweeps every fifteen minutes: the broken one is tried four times.
    enqueued.length = 0;
    const start = now.getTime();
    for (let minute = 15; minute <= 24 * 60; minute += 15) {
      now = new Date(start + minute * 60000);
      await jobs.sweep.run({}, ctx);
    }
    expect(enqueued.filter((id) => id === broken.id)).toHaveLength(4);
  });
  it.each(['gradual', 'discourse'])(
    'does not reuse %s accounts and checkpoints for a different community',
    async (kind) => {
      const ws = await seedWorkspace(t.system),
        connector: Connector =
          kind === 'discourse'
            ? (discourseConnector as unknown as Connector)
            : {
                ...fixture(),
                configSchema: z.object({ baseUrl: z.string(), enabled: z.boolean().default(true) }),
              };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind, config: { baseUrl: 'https://first.example' } }, connector),
      );
      await expect(
        t.db.tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: connection.id,
            config: { baseUrl: 'https://second.example' },
            connectorFor: () => connector,
          }),
        ),
      ).rejects.toThrow('Create a new connection');
      if (kind === 'discourse')
        await expect(
          t.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: connection.id,
              config: { idp: 'another-provider' },
              connectorFor: () => connector,
            }),
          ),
        ).rejects.toThrow('Create a new connection');
    },
  );
  it.each([
    { retryAfterSeconds: Number.MAX_VALUE, delay: 86_400 },
    {
      status: 429,
      response: { headers: { 'retry-after': 'Sun, 13 Sep 2026 12:02:00 GMT' } },
      delay: 120,
    },
  ])(
    'bounds queue rate deferrals and uses the worker clock ($delay seconds)',
    async ({ delay, ...details }) => {
      const ws = await seedWorkspace(t.system),
        now = new Date('2026-09-13T12:00:00Z');
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          throw Object.assign(new Error('limited'), details);
        },
      };
      const row = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
      let startAfter: unknown;
      await job.run({ workspaceId: ws, connectionId: row.id, deferrals: 0 }, {
        db: t.db,
        now: () => now,
        jobId: randomUUID(),
        enqueue: async (_job: unknown, _payload: unknown, options: { startAfter?: unknown }) => {
          startAfter = options.startAfter;
          return randomUUID();
        },
      } as never);
      expect(startAfter).toEqual(new Date(now.getTime() + delay * 1000));
    },
  );
  it('rides out ten capacity refusals without a deferral, an error status or an unhealthy event', async () => {
    const ws = await seedWorkspace(t.system);
    let reads = 0;
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        reads++;
        if (reads <= 10) throw new PieceCapacityError();
        return { fragments: [], activities: [], stats: {}, nextCursor: null };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const now = new Date('2026-11-04T12:00:00Z');
    let payload: BackfillPagePayload = {
      workspaceId: ws,
      connectionId: connection.id,
      deferrals: 8,
    };
    const delays: number[] = [];
    for (let round = 0; round < 10; round++) {
      let next: BackfillPagePayload | undefined;
      await job.run(payload, {
        db: t.db,
        now: () => now,
        jobId: randomUUID(),
        enqueue: async (
          _job: unknown,
          queued: BackfillPagePayload,
          options: { startAfter: Date },
        ) => {
          next = queued;
          delays.push((options.startAfter.getTime() - now.getTime()) / 1000);
          return randomUUID();
        },
      } as never);
      if (next === undefined) throw new Error('capacity must requeue the page');
      expect(next.deferrals).toBe(8);
      payload = next;
    }
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(30);
    expect(Math.max(...delays)).toBeLessThanOrEqual(60);
    const state = await t.db.tenant(ws, async (tx) => ({
      connection: (await tx.select().from(schema.connections))[0],
      events: await tx.select().from(schema.outboundEvents),
      runs: await listConnectionRuns(tx, { id: connection.id }),
    }));
    expect(state.connection?.status).toBe('active');
    expect(state.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    expect(state.runs.runs[0]).toMatchObject({ status: 'deferred' });
    await job.run(payload, {
      db: t.db,
      now: () => now,
      jobId: randomUUID(),
      enqueue: async () => randomUUID(),
    } as never);
    expect(reads).toBe(11);
    const [after] = await t.db.tenant(ws, (tx) => tx.select().from(schema.connections));
    expect(after?.status).toBe('active');
  });
  it('fails a terminal import on capacity without blaming the connection', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        throw new PieceCapacityError();
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await expect(runBackfill(t.db, ws, connection.id, connector, {})).rejects.toThrow();
    const state = await t.db.tenant(ws, async (tx) => ({
      connection: (await tx.select().from(schema.connections))[0],
      events: await tx.select().from(schema.outboundEvents),
      run: (await tx.select().from(schema.ingestRuns))[0],
    }));
    expect(state.connection?.status).toBe('active');
    expect(state.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    expect(state.run).toMatchObject({ status: 'failed', error: PIECE_BUSY_MESSAGE });
  });
  it('gives a queued page a job admission deadline and a terminal import none', async () => {
    const ws = await seedWorkspace(t.system);
    const deadlines: (number | undefined)[] = [];
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx) => {
        deadlines.push(ctx.pieceAdmissionDeadline);
        return { fragments: [], activities: [], stats: {}, nextCursor: null };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await runBackfill(t.db, ws, connection.id, connector, {});
    const before = Date.now();
    await backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) }).run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0 },
      {
        db: t.db,
        now: () => new Date(),
        jobId: randomUUID(),
        enqueue: async () => randomUUID(),
      } as never,
    );
    expect(deadlines[0]).toBeUndefined();
    expect(deadlines[1]).toBeGreaterThanOrEqual(before + PIECE_JOB_ADMISSION_MS);
    expect(deadlines[1]).toBeLessThan(before + PIECE_JOB_ADMISSION_MS + 30_000);
  });
  it('records a paced queued page as waiting, then recovers without false failure or extra pages', async () => {
    const ws = await seedWorkspace(t.system);
    let reads = 0;
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        reads++;
        if (reads === 2)
          throw Object.assign(new Error('private provider detail'), { retryAfterSeconds: 1 });
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: reads === 1 ? { page: 2 } : null,
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const queued: BackfillPagePayload[] = [];
    const run = (payload: BackfillPagePayload) =>
      job.run(payload, {
        db: t.db,
        now: () => new Date(),
        jobId: randomUUID(),
        enqueue: async (_job: unknown, next: BackfillPagePayload) => {
          queued.push(next);
          return randomUUID();
        },
      } as never);
    await run({ workspaceId: ws, connectionId: connection.id, deferrals: 0 });
    await run(BackfillPagePayload.parse(queued.shift()));
    const pending = await t.db.tenant(ws, async (tx) => {
      const [connectionRow] = await tx.select().from(schema.connections);
      const events = await tx.select().from(schema.outboundEvents);
      return { connectionRow, events, runs: await listConnectionRuns(tx, { id: connection.id }) };
    });
    expect(pending.connectionRow?.status).toBe('active');
    expect(pending.connectionRow?.backfillCursor).toEqual({ page: 2 });
    expect(pending.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    expect(pending.events.filter((event) => event.topic === 'import.completed')).toHaveLength(1);
    expect(pending.runs.runs).toHaveLength(1);
    expect(pending.runs.runs[0]).toMatchObject({ status: 'deferred', pages: 1 });
    expect(pending.runs.runs[0]).not.toHaveProperty('error');
    expect(
      sourceHealth({
        kind: 'gradual',
        direction: 'source',
        status: 'active',
        missing: false,
        emailScopeMissing: false,
        verifyFailed: false,
        runStatus: 'deferred',
        hasRun: true,
        importComplete: false,
        newerImportStaged: false,
        now: new Date(),
      }),
    ).toEqual({ state: 'ingesting' });
    expect(queued[0]?.deferrals).toBe(1);
    await run(BackfillPagePayload.parse(queued.shift()));
    const recovered = await t.db.tenant(ws, async (tx) => ({
      attempts: await tx.select().from(schema.ingestRuns),
      runs: await listConnectionRuns(tx, { id: connection.id }),
      events: await tx.select().from(schema.outboundEvents),
    }));
    expect(recovered.attempts).toHaveLength(3); // Keep the deferred attempt in history.
    expect(recovered.attempts.filter((attempt) => attempt.status === 'deferred')).toHaveLength(1);
    expect(recovered.runs.runs).toHaveLength(1);
    expect(recovered.runs.runs[0]).toMatchObject({ status: 'succeeded', pages: 2 });
    expect(recovered.runs.runs[0]).not.toHaveProperty('error');
    expect(recovered.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    expect(JSON.stringify(recovered)).not.toContain('private provider detail');
  });

  it('restarts a refused continuation without duplicating the first page', async () => {
    const ws = await seedWorkspace(t.system);
    const seen: unknown[] = [];
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, cursor) => {
        seen.push(cursor);
        if (cursor !== null)
          throw new ConnectorCheckpointError(
            'Fixture source settings changed. Restart with --cursor null',
          );
        const posts = seen.length === 1 ? ['a'] : ['a', 'b'];
        return {
          fragments: [],
          stats: {},
          nextCursor: seen.length === 1 ? { page: 2 } : null,
          activities: posts.map((externalId) => ({
            source: 'gradual' as const,
            connectionId: ctx.connectionId,
            externalId,
            identityExternalId: 'author',
            type: 'post',
            occurredAt: '2026-01-01T00:00:00Z',
            payload: {},
          })),
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const queued: BackfillPagePayload[] = [];
    const start = { workspaceId: ws, connectionId: connection.id, deferrals: 0 };
    const run = (payload: BackfillPagePayload) =>
      job.run(payload, {
        db: t.db,
        now: () => new Date(),
        jobId: randomUUID(),
        jobName: job.name,
        enqueue: async (_job, child) => {
          queued.push(BackfillPagePayload.parse(child));
          return randomUUID();
        },
        log: () => {},
      });
    const read = () =>
      t.db.tenant(ws, async (tx) => ({
        source: (await listConnections(tx)).find((r) => r.id === connection.id),
        posts: (await tx.select().from(schema.activityEvents)).map((r) => r.externalId).sort(),
        identities: (await tx.select().from(schema.identities)).length,
      }));
    await run(start);
    expect((await read()).posts).toEqual(['a']);
    const next = queued.shift();
    if (!next) throw new Error('Missing continuation');
    expect(next).toMatchObject({ continuation: true, cursor: { page: 2 } });
    await run(next);
    expect((await read()).source?.restartRequired).toContain('Restart the import');
    await run({ ...start, cursor: null });
    const final = await read();
    expect(queued).toEqual([]);
    expect(seen).toEqual([null, { page: 2 }, null]);
    expect(final.source).not.toHaveProperty('restartRequired');
    expect(final.posts).toEqual(['a', 'b']);
    expect(final.identities).toBe(1);
  });

  it('names the restart for a stale position, lists the failed run by itself, and recovers from the start', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async (_ctx, cursor) => {
        if (cursor !== null)
          throw new ConnectorCheckpointError(
            'Fixture source settings changed; restart with --cursor null',
          );
        return { fragments: [], activities: [], stats: {}, nextCursor: null };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: { enabled: true } }, connector),
    );
    // The walk that left the position began long before today's attempt.
    const old = await t.db.tenant(ws, async (tx) => {
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({
          connectionId: connection.id,
          kind: 'backfill',
          status: 'succeeded',
          walkId: randomUUID(),
          startedAt: new Date('2000-10-01T00:00:00Z'),
          finishedAt: new Date('2000-10-01T00:00:01Z'),
          counts: { pages: 1 },
        })
        .returning();
      if (!run) throw new Error('Missing run');
      await tx
        .update(schema.connections)
        .set({ backfillCursor: { page: 2 }, cursorRunId: run.id })
        .where(eq(schema.connections.id, connection.id));
      return run;
    });
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const run = (payload: Record<string, unknown>) =>
      job.run(
        BackfillPagePayload.parse({ workspaceId: ws, connectionId: connection.id, ...payload }),
        {
          db: t.db,
          now: () => new Date(),
          jobId: randomUUID(),
          enqueue: async () => randomUUID(),
          log: () => {},
        } as never,
      );
    const read = () =>
      t.db.tenant(ws, async (tx) => ({
        source: (await listConnections(tx)).find((row) => row.id === connection.id),
        history: await listConnectionRuns(tx, { id: connection.id }),
      }));

    // Every retry would be refused too, so the job ends here.
    await run({});
    const failed = await read();
    expect(failed.source?.restartRequired).toContain('Restart the import');
    expect(failed.source?.lastRun).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Restart the import'),
    });
    expect(failed.history.runs).toHaveLength(2);
    expect(failed.history.runs[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Restart the import'),
    });
    expect(failed.history.runs[1]).toMatchObject({ id: old.id, status: 'succeeded', pages: 1 });

    // Neither does anything that never reads the saved position: avatar hashes
    // (`backfill`), an app trigger's poll, or a delivery that arrives in between.
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.ingestRuns).values(
        (['backfill', 'poll', 'webhook'] as const).map((kind, i) => ({
          connectionId: connection.id,
          kind,
          status: 'succeeded' as const,
          startedAt: new Date(Date.now() + 1000 + i),
          finishedAt: new Date(Date.now() + 1000 + i),
          counts: { pages: 1 },
        })),
      ),
    );
    const delivered = await read();
    expect(delivered.source?.lastRun).toMatchObject({ kind: 'webhook', status: 'succeeded' });
    expect(delivered.source?.restartRequired).toContain('Restart the import');

    // An MCP client sends the null in the hint as text.
    await run({ cursor: 'null' });
    const restarted = await read();
    expect(restarted.source).not.toHaveProperty('restartRequired');
    expect(restarted.source?.health.state).not.toBe('attention');

    // A position the caller named fails its job, since that can be refused
    // before a run is recorded. A walk's own next page leaves only its run.
    const position = { page: 2 };
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ backfillCursor: position, cursorRunId: old.id })
        .where(eq(schema.connections.id, connection.id)),
    );
    await expect(run({ cursor: position })).rejects.toMatchObject({ permanent: true });
    await run({ cursor: position, continuation: true });
    expect((await read()).source?.restartRequired).toContain('Restart the import');
  });

  describe('a deferred run whose scheduled retry finds polling off', () => {
    const setupRuntime = () =>
      ({
        connectorFor: () => fixture(),
        credentialsFor: () => ({}),
        publicUrl: 'http://localhost:3000',
      }) as never;
    async function setup(backfill: Connector['backfill']) {
      const ws = await seedWorkspace(t.system);
      const connector: Connector = { ...fixture(), backfill };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: { enabled: true } }, connector),
      );
      const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
      const queued: BackfillPagePayload[] = [];
      const run = (payload: BackfillPagePayload) =>
        job.run(payload, {
          db: t.db,
          now: () => new Date(),
          jobId: randomUUID(),
          enqueue: async (_job: unknown, next: BackfillPagePayload) => {
            queued.push(next);
            return randomUUID();
          },
        } as never);
      const next = async () => run(BackfillPagePayload.parse(queued.shift()));
      const disable = () =>
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ config: { ...connection.config, enabled: false } })
            .where(eq(schema.connections.id, connection.id)),
        );
      const view = () =>
        t.db.tenant(ws, async (tx) =>
          (await listConnections(tx)).find((c) => c.id === connection.id),
        );
      const runs = () =>
        t.db.tenant(ws, (tx) =>
          tx.select().from(schema.ingestRuns).orderBy(schema.ingestRuns.startedAt),
        );
      return { ws, connection, run, next, disable, view, runs, queued };
    }
    const limited = () =>
      Object.assign(new Error('limited'), { status: 429, retryAfterSeconds: 60 });

    it.each(['disabled', 'paused', 'disconnected', 'needs_reauth'] as const)(
      'closes only the scheduled attempt when the source is %s, including on redelivery',
      async (stop) => {
        let reads = 0;
        const f = await setup(async () => {
          if (++reads <= 2) throw limited();
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        });
        const request = { workspaceId: f.ws, connectionId: f.connection.id, deferrals: 0 };
        await f.run({ ...request, scheduled: true });
        await f.run(request);
        const [scheduled, manual] = await f.runs();
        if (!scheduled || !manual) throw new Error('expected both deferred attempts');
        expect(scheduled.walkId).not.toBe(manual.walkId);
        const retry = BackfillPagePayload.parse(f.queued.shift());
        expect(retry.deferredRunId).toBe(scheduled.id);
        if (stop === 'disabled') await f.disable();
        else
          await t.db.tenant(f.ws, (tx) =>
            tx
              .update(schema.connections)
              .set({ status: stop })
              .where(eq(schema.connections.id, f.connection.id)),
          );
        await f.run(retry);
        await f.run(retry);
        expect(reads).toBe(2);
        expect(await f.runs()).toEqual([{ ...scheduled, status: 'succeeded' }, manual]);
        const history = await t.db.tenant(f.ws, (tx) =>
          listConnectionRuns(tx, { id: f.connection.id }),
        );
        expect(history.runs.map(({ id, status, pages }) => ({ id, status, pages }))).toEqual([
          { id: manual.id, status: 'deferred', pages: 0 },
          { id: scheduled.id, status: 'succeeded', pages: 0 },
        ]);
        if (stop === 'disabled' || stop === 'paused') {
          await f.next();
          expect(reads).toBe(3);
          expect((await f.view())?.health.state).not.toBe('ingesting');
        }
      },
    );

    it('closes a hand-queued wait once another run has finished the import', async () => {
      let refuse = false;
      const f = await setup(async (_ctx, cursor) => {
        if (refuse) throw limited();
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: cursor === null ? { page: 2 } : null,
        };
      });
      const request = { workspaceId: f.ws, connectionId: f.connection.id, deferrals: 0 };
      await f.run(request);
      refuse = true;
      await f.next();
      const waiting = (await f.runs()).find((run) => run.status === 'deferred');
      const retry = BackfillPagePayload.parse(f.queued.shift());
      expect(retry.deferredRunId).toBe(waiting?.id);
      refuse = false;
      await f.run(request); // Resumes the saved position and finishes.
      await f.run(retry);
      expect((await f.runs()).map((run) => run.status)).not.toContain('deferred');
    });

    it('closes a legacy first-page wait only when its walk identifies one attempt', async () => {
      const f = await setup(async () => {
        throw limited();
      });
      const request = {
        workspaceId: f.ws,
        connectionId: f.connection.id,
        deferrals: 0,
        scheduled: true,
      };
      await f.run(request);
      const unique = BackfillPagePayload.parse(f.queued.shift());
      await f.run(request);
      await f.next(); // A second wait in the same walk makes its attempt ambiguous.
      const ambiguous = BackfillPagePayload.parse(f.queued.shift());
      await f.disable();
      const before = await f.runs();
      await f.run({ ...unique, continuation: true, deferredRunId: undefined });
      await f.run({ ...ambiguous, deferredRunId: undefined });
      expect(await f.runs()).toEqual(before);
      await f.run({ ...unique, deferredRunId: undefined });
      expect(await f.runs()).toEqual([{ ...before[0], status: 'succeeded' }, ...before.slice(1)]);
    });

    it('a source that never imported does not read healthy from the close', async () => {
      const f = await setup(async () => {
        throw limited();
      });
      await f.run({
        workspaceId: f.ws,
        connectionId: f.connection.id,
        deferrals: 0,
        scheduled: true,
      });
      expect((await f.view())?.health.state).toBe('ingesting');
      await f.disable();
      await f.next();
      expect((await f.runs()).map((row) => row.status)).toEqual(['succeeded']);
      expect(f.queued).toEqual([]);
      expect((await f.view())?.health).toEqual({ state: 'no_recent_data' });
      // Setup readiness reads past it too, and its walk read no page.
      const readiness = await t.db.tenant(f.ws, (tx) => setupStatus(tx, setupRuntime()));
      expect(readiness.connections[0]).toMatchObject({ lastImport: null, lastIngest: null });
      const history = await t.db.tenant(f.ws, (tx) =>
        listConnectionRuns(tx, { id: f.connection.id }),
      );
      expect(history.runs[0]?.pages).toBe(0);
    });

    it('setup readiness reports the last real run behind the close', async () => {
      let reads = 0;
      const f = await setup(async () => {
        reads++;
        if (reads === 2) throw limited();
        return { fragments: [], activities: [], stats: {}, nextCursor: { page: 2 } };
      });
      await f.run({
        workspaceId: f.ws,
        connectionId: f.connection.id,
        deferrals: 0,
        scheduled: true,
      });
      await f.next();
      const pagesBefore = (
        await t.db.tenant(f.ws, (tx) => listConnectionRuns(tx, { id: f.connection.id }))
      ).runs[0]?.pages;
      await f.disable();
      await f.next();
      const [first] = await f.runs();
      const readiness = await t.db.tenant(f.ws, (tx) => setupStatus(tx, setupRuntime()));
      expect(readiness.connections[0]).toMatchObject({
        lastImport: { status: 'succeeded', startedAt: first?.startedAt.toISOString() },
        lastIngest: { id: first?.id, status: 'succeeded' },
      });
      expect(
        (await t.db.tenant(f.ws, (tx) => listConnectionRuns(tx, { id: f.connection.id }))).runs[0]
          ?.pages,
      ).toBe(pagesBefore);
    });

    it('closes the latest run of a continued walk and leaves earlier deferrals in history', async () => {
      let reads = 0;
      const f = await setup(async () => {
        reads++;
        if (reads === 2 || reads === 4) throw limited();
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: { page: reads === 1 ? 2 : 3 },
        };
      });
      await f.run({
        workspaceId: f.ws,
        connectionId: f.connection.id,
        deferrals: 0,
        scheduled: true,
      });
      for (let i = 0; i < 3; i++) await f.next();
      const before = await f.runs();
      expect(before.map((row) => row.status)).toEqual([
        'succeeded',
        'deferred',
        'succeeded',
        'deferred',
      ]);
      const latest = before[3];
      if (!latest) throw new Error('Missing latest run');
      // A continued walk keeps its first walk id, not the retry's.
      expect(latest.walkId).toBe(before[0]?.walkId);
      expect(f.queued[0]?.retryWalkId).not.toBe(latest.walkId);
      await f.disable();
      await f.next();
      const after = await f.runs();
      expect(after[1]).toEqual(before[1]);
      expect(after[3]?.status).toBe('succeeded');
      expect((await f.view())?.health.state).not.toBe('ingesting');
    });
  });

  it('keeps first-page rate waits and recovery in the same walk with zero completed pages', async () => {
    const ws = await seedWorkspace(t.system);
    let reads = 0;
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        if (++reads === 1) throw Object.assign(new Error('limited'), { retryAfterSeconds: 1 });
        return { fragments: [], activities: [], stats: {}, nextCursor: null };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    let next: BackfillPagePayload | undefined;
    const run = (payload: BackfillPagePayload) =>
      job.run(payload, {
        db: t.db,
        now: () => new Date(),
        jobId: randomUUID(),
        enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
          next = payload;
          return randomUUID();
        },
      } as never);
    await run({ workspaceId: ws, connectionId: connection.id, deferrals: 0 });
    const pending = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }));
    expect(pending.runs).toHaveLength(1);
    expect(pending.runs[0]).toMatchObject({ status: 'deferred', pages: 0 });
    await run(BackfillPagePayload.parse(next));
    const recovered = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection.id }));
    expect(recovered.runs).toHaveLength(1);
    expect(recovered.runs[0]).toMatchObject({
      id: pending.runs[0]?.id,
      status: 'succeeded',
      pages: 1,
    });
  });

  it('records a retry-scheduling failure without blaming provider credentials', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async () => {
        throw Object.assign(new Error('private provider detail'), { retryAfterSeconds: 1 });
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const jobId = randomUUID();
    // pg-boss retries the same payload: a child was never scheduled, so its
    // deferral counter has not advanced. Exhausting those retries must not leave
    // every attempt as "waiting" forever.
    for (let attempt = 0; attempt < 9; attempt++) {
      await expect(
        job.run({ workspaceId: ws, connectionId: connection.id, deferrals: 0 }, {
          db: t.db,
          now: () => new Date(),
          jobId,
          enqueue: async () => {
            throw new Error('private queue detail');
          },
        } as never),
      ).rejects.toThrow('Unexpected failure');
    }
    const result = await t.db.tenant(ws, async (tx) => ({
      runs: await tx.select().from(schema.ingestRuns),
      groups: await listConnectionRuns(tx, { id: connection.id }),
      events: await tx.select().from(schema.outboundEvents),
      connections: await tx.select().from(schema.connections),
    }));
    expect(result.runs).toHaveLength(9);
    expect(result.runs.every((run) => run.status === 'failed')).toBe(true);
    expect(result.groups.runs).toHaveLength(1);
    expect(result.groups.runs[0]?.status).toBe('failed');
    expect(result.connections[0]?.status).toBe('active');
    expect(result.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it.each(['exhausted', 'provider-error', 'terminal'] as const)(
    'retains a real failure for %s instead of calling it a deferral',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          throw Object.assign(
            new Error('private provider detail'),
            mode === 'provider-error' ? { status: 500 } : { retryAfterSeconds: 1 },
          );
        },
      };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      let enqueues = 0;
      const operation =
        mode === 'terminal'
          ? runBackfill(t.db, ws, connection.id, connector, {}, { pages: 1 })
          : backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) }).run(
              {
                workspaceId: ws,
                connectionId: connection.id,
                deferrals: mode === 'exhausted' ? 8 : 0,
              },
              {
                db: t.db,
                now: () => new Date(),
                jobId: randomUUID(),
                enqueue: async () => {
                  enqueues++;
                  return randomUUID();
                },
              } as never,
            );
      await expect(operation).rejects.toThrow();
      expect(enqueues).toBe(0);
      const state = await t.db.tenant(ws, async (tx) => ({
        runs: await tx.select().from(schema.ingestRuns),
        events: await tx.select().from(schema.outboundEvents),
      }));
      expect(state.runs).toHaveLength(1);
      expect(state.runs[0]?.status).toBe('failed');
      expect(state.events.filter((event) => event.topic === 'connection.unhealthy')).toHaveLength(
        1,
      );
      expect(JSON.stringify(state)).not.toContain('private provider detail');
    },
  );

  it('uses capabilities for existing kinds and keeps historical walkers off the scheduler', async () => {
    const ws = await seedWorkspace(t.system);
    const daily: Connector = {
      ...fixture(),
      name: 'discourse',
      source: 'discourse',
      polling: { intervalMinutes: 1440, defaultEnabled: false, walk: 'reconciliation' },
      configSchema: z.object({ enabled: z.boolean().optional() }),
    };
    const { polling: _polling, ...historicalBase } = fixture();
    const historical: Connector = { ...historicalBase, name: 'github', source: 'github' };
    const disabled = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'discourse', config: {} }, daily),
    );
    const enabled = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'discourse', config: { enabled: true } }, daily),
    );
    const manual = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'github', config: { enabled: true } }, historical),
    );
    const enqueued: unknown[] = [];
    const job = { name: 'ingest.backfill_page' } as never;
    const jobs = pieceJobs({
      connectorFor: (row) => (row.kind === 'discourse' ? daily : historical),
      dispatch: async () => {},
      nativeBackfill: job,
    });
    const now = new Date();
    await jobs.sweep.run({}, {
      db: t.db,
      now: () => now,
      enqueue: async (job: unknown, payload: unknown) => {
        enqueued.push({ job, payload });
        return 'queued';
      },
    } as never);
    expect(enqueued).toEqual([
      {
        job,
        payload: { workspaceId: ws, connectionId: enabled.id, deferrals: 0, scheduled: true },
      },
    ]);
    expect(disabled.id).not.toBe(enabled.id);
    await runBackfill(t.db, ws, manual.id, historical, {});
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, manual.id))).revision).toBe(1);
    await runBackfill(t.db, ws, enabled.id, daily, {}, { now: () => now });
    expect(
      (await t.db.tenant(ws, (tx) => readPieceStore(tx, enabled.id))).state?.nextPollAt,
    ).toEqual(new Date(now.getTime() + 1440 * 60000));
  });
  it('does not let concurrent importers overwrite a newer committed checkpoint', async () => {
    const ws = await seedWorkspace(t.system);
    let release: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let callers = 0;
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx) => {
        if (++callers === 2) release();
        await barrier;
        return {
          fragments: [],
          activities: [],
          nextCursor: null,
          stats: {},
          pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const outcomes = await Promise.allSettled([
      runBackfill(t.db, ws, connection.id, connector, {}),
      runBackfill(t.db, ws, connection.id, connector, {}),
    ]);
    expect(outcomes.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).toMatchObject({
      revision: 1,
      store: { count: 1 },
    });
  });
  it.each(['successful import', 'configuration change'])(
    'keeps current health when an older page fails after a %s',
    async (change) => {
      const ws = await seedWorkspace(t.system);
      let changeWhileReading: () => Promise<void>;
      let reads = 0;
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          if (++reads === 1) {
            await changeWhileReading();
            throw Object.assign(new Error('Service unavailable'), { status: 503 });
          }
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        },
      };
      const source = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      const run = () => runBackfill(t.db, ws, source.id, connector, {});
      changeWhileReading = async () => {
        if (change === 'successful import') await run();
        else
          await t.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: source.id,
              config: { enabled: false },
              connectorFor: () => connector,
            }),
          );
      };
      await expect(run()).rejects.toThrow('Service unavailable');
      await t.db.tenant(ws, async (tx) => {
        expect(
          await tx.select({ status: schema.connections.status }).from(schema.connections),
        ).toEqual([{ status: 'active' }]);
        const runs = await tx
          .select({ status: schema.ingestRuns.status })
          .from(schema.ingestRuns)
          .orderBy(schema.ingestRuns.startedAt);
        expect(runs.map((run) => run.status)).toEqual(
          change === 'successful import' ? ['failed', 'succeeded'] : ['failed'],
        );
        expect(
          await tx
            .select({ id: schema.outboundEvents.id })
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'connection.unhealthy')),
        ).toEqual([]);
      });
    },
  );
  it('does not reactivate a source stopped while its page was in flight', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx) => {
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'paused' })
            .where(eq(schema.connections.id, ctx.connectionId)),
        );
        return {
          fragments: [
            {
              source: 'gradual',
              connectionId: ctx.connectionId,
              externalId: 'stopped',
              field: 'handle',
              value: 'stopped',
              verified: false,
              observedAt: ctx.now(),
              ingestRunId: ctx.ingestRunId,
            },
          ],
          activities: [
            {
              source: 'gradual',
              connectionId: ctx.connectionId,
              externalId: 'stopped-post',
              identityExternalId: 'stopped',
              type: 'post',
              occurredAt: ctx.now(),
              payload: {},
            },
          ],
          nextCursor: null,
          stats: {},
          pieceStore: { count: 999 },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await expect(runBackfill(t.db, ws, connection.id, connector, {})).rejects.toThrow('stopped');
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    expect(row?.status).toBe('paused');
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).revision).toBe(0);
    const [run] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.connectionId, connection.id)),
    );
    expect(run?.status).toBe('failed');
    expect(run?.counts).toMatchObject({
      pages: 0,
      fragments: 0,
      activities: 0,
      observations: 0,
      activityEvents: 0,
    });
  });
  it.each(['paused', 'disconnected', 'needs_reauth', 'disabled'] as const)(
    'rechecks queued eligibility at the locked import snapshot (%s)',
    async (status) => {
      const ws = await seedWorkspace(t.system);
      let reads = 0;
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          reads++;
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        },
      };
      const row = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      // The scheduler may already have checked an active source before this change.
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set(status === 'disabled' ? { config: { enabled: false } } : { status })
          .where(eq(schema.connections.id, row.id)),
      );
      await expect(
        runBackfill(
          t.db,
          ws,
          row.id,
          connector,
          {},
          {
            pages: 1,
            queuedPageId: randomUUID(),
            scheduled: true,
          },
        ),
      ).rejects.toBeInstanceOf(BackfillNotEligible);
      expect(reads).toBe(0);
      expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id))).revision).toBe(0);
    },
  );
  it('recovers a failed enqueue on the next sweep rather than waiting a daily interval', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      polling: { intervalMinutes: 1440, defaultEnabled: true, walk: 'incremental' },
    };
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const jobs = pieceJobs({
      connectorFor: () => connector,
      dispatch: async () => {},
      nativeBackfill: { name: 'ingest.backfill_page' } as never,
    });
    const now = new Date();
    /*
     * Use the job’s clock to make the state due a minute ago. The database’s
     * `now()` can be ahead of that clock, making a new connection not yet due
     * and testing clock skew instead of recovery.
     */
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(now.getTime() - 60000) })
        .where(eq(schema.pieceStates.connectionId, row.id)),
    );
    // The sweep reads every workspace's due states, earlier tests' included;
    // only this connection's enqueue is under test, and only it fails.
    const mine = (payload: unknown) =>
      (payload as { connectionId?: string } | undefined)?.connectionId === row.id;
    const ctx = {
      db: t.db,
      now: () => now,
      enqueue: async (_job: unknown, payload: unknown) => {
        if (mine(payload)) throw new Error('queue unavailable');
        return 'queued';
      },
    };
    await expect(jobs.sweep.run({}, ctx as never)).rejects.toThrow('queue unavailable');
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id))).state?.nextPollAt).toEqual(
      now,
    );
    let calls = 0;
    await jobs.sweep.run({}, {
      ...ctx,
      enqueue: async (_job: unknown, payload: unknown) => {
        if (mine(payload)) calls++;
        return 'queued';
      },
    } as never);
    expect(calls).toBe(1);
  });
  it('resumes queued continuations from newer manual progress without restarting completed imports', async () => {
    const ws = await seedWorkspace(t.system);
    const visited: unknown[] = [];
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, cursor) => {
        visited.push(cursor);
        const page = Number((cursor as { page?: number } | null)?.page ?? 1);
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: page < 3 ? { page: page + 1 } : null,
          pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    let continuation: BackfillPagePayload | undefined;
    const ctx = {
      db: t.db,
      now: () => new Date(),
      jobId: randomUUID(),
      enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
        continuation = payload;
        return randomUUID();
      },
    };
    await job.run({ workspaceId: ws, connectionId: connection.id, deferrals: 0 }, ctx as never);
    if (!continuation) throw new Error('Missing continuation');
    await runBackfill(t.db, ws, connection.id, connector, {}, { pages: 1 });
    await job.run(continuation, { ...ctx, jobId: randomUUID() } as never);
    expect(visited).toEqual([null, { page: 2 }, { page: 3 }]);
    // A second delayed copy must not turn a completed import into a new cycle.
    await job.run(continuation, { ...ctx, jobId: randomUUID() } as never);
    expect(visited).toHaveLength(3);
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store).toEqual({
      count: 3,
    });
  });
  /**
   * Tag-filtered routing treats an incremental poll as a live
   * path and a walk as history, so the run says which it was. The scheduler's
   * first walk of a fresh connection is history; its runs after the initial
   * walk completed are polls; a walk somebody starts by hand stays a backfill.
   */
  it('records scheduled runs after the initial walk as polls, and nothing else', async () => {
    const ws = await seedWorkspace(t.system),
      connector = fixture();
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const kindOf = async (report: { ingestRunId: string | null }) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.id, report.ingestRunId as string)),
        )
      )[0]?.kind;
    const first = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(await kindOf(first)).toBe('backfill');
    const poll = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(await kindOf(poll)).toBe('poll');
    const manual = await runBackfill(t.db, ws, connection.id, connector, {}, { cursor: null });
    expect(await kindOf(manual)).toBe('backfill');
  });

  /**
   * A reconciliation walk re-reads history, so an old reply first seen on it
   * must not open the tag gate as live. Discourse, flarum, verint, circle and
   * bevy declare `polling.walk: 'reconciliation'`; webhooks are their live
   * path. Every page is history, including a continuation enqueued as a poll
   * by an earlier release.
   */
  it('records a full-reconciliation connector’s scheduled runs as backfill, never poll', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      name: 'discourse',
      source: 'discourse',
      polling: { intervalMinutes: 1440, defaultEnabled: true, walk: 'reconciliation' },
      backfill: async (ctx, cursor) => ({
        fragments: [],
        activities: [],
        stats: {},
        nextCursor: (cursor as { page?: number } | null)?.page === 2 ? null : { page: 2 },
        pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
      }),
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'discourse', config: {} }, connector),
    );
    const kinds = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.connectionId, connection.id)),
        )
      ).map((row) => row.kind);
    const first = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(first.done).toBe(true);
    // The daily cycle after the first complete walk: a poll for an incremental
    // connector, history for this one.
    const daily = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(daily.done).toBe(true);
    // Through the queue, and with a continuation already told it is a poll.
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const sent: BackfillPagePayload[] = [];
    const ctx = () => ({
      db: t.db,
      now: () => new Date(),
      jobId: randomUUID(),
      enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
        sent.push(payload);
        return randomUUID();
      },
    });
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
      ctx() as never,
    );
    const rest = sent.shift();
    if (!rest) throw new Error('Missing continuation');
    expect(rest.poll).toBeUndefined();
    await job.run({ ...rest, poll: true }, ctx() as never);
    expect(await kinds()).toEqual(['backfill', 'backfill', 'backfill', 'backfill']);
  });

  /**
   * `polling.walk` is required by the contract, but only the type checker
   * says so: a connector assembled by a spread or a cast can arrive without
   * it. Such a walk is history, the side every other absent flag takes, not
   * a poll that would open the tag gate for whatever it re-reads.
   */
  it('records a scheduled walk whose connector does not say what it reads as backfill', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = {
      ...fixture(),
      polling: { intervalMinutes: 1440, defaultEnabled: true },
      backfill: async () => ({ fragments: [], activities: [], stats: {}, nextCursor: null }),
    } as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    const daily = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    const [run] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ kind: schema.ingestRuns.kind })
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.id, daily.ingestRunId as string)),
    );
    expect(run?.kind).toBe('backfill');
  });

  /**
   * The kind comes from what started the walk, not from whether
   * the connection has ever completed one. A manual re-walk from the beginning
   * that stops after N pages leaves its cursor mid-history; the scheduler that
   * picks it up next is continuing that history, not polling.
   */
  it('labels a scheduled continuation of a manual re-walk as backfill, and a scheduled poll chain as poll throughout', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, cursor) => {
        const page = Number((cursor as { page?: number } | null)?.page ?? 1);
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: page < 3 ? { page: page + 1 } : null,
          pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const kindOf = async (id: string | null) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.id, id as string)),
        )
      )[0]?.kind;
    const queuedKind = async (jobId: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.queuedPageId, jobId)),
        )
      )[0]?.kind;
    // The initial walk completes: from here on a scheduled cycle is a poll.
    const initial = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(initial.done).toBe(true);
    expect(await kindOf(initial.ingestRunId)).toBe('backfill');

    // `ocmgr ingest <id> --cursor null --pages 1`: a re-walk left mid-history.
    const rewalk = await runBackfill(
      t.db,
      ws,
      connection.id,
      connector,
      {},
      { cursor: null, pages: 1 },
    );
    expect(await kindOf(rewalk.ingestRunId)).toBe('backfill');
    expect(rewalk.nextCursor).toEqual({ page: 2 });

    // The scheduler's next run, directly and through the queue, continues it.
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const sent: BackfillPagePayload[] = [];
    const ctx = (jobId: string) => ({
      db: t.db,
      now: () => new Date(),
      jobId,
      enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
        sent.push(payload);
        return randomUUID();
      },
    });
    const head = randomUUID();
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
      ctx(head) as never,
    );
    expect(await queuedKind(head)).toBe('backfill');
    const rest = sent.shift();
    if (!rest) throw new Error('Missing continuation');
    expect(rest.poll).toBeUndefined();
    const tail = randomUUID();
    await job.run(rest, ctx(tail) as never);
    expect(await queuedKind(tail)).toBe('backfill');

    // The re-walk is finished. The scheduler's next cycle begins its own walk:
    // a poll, and so is every page of it.
    const pollHead = randomUUID();
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
      ctx(pollHead) as never,
    );
    expect(await queuedKind(pollHead)).toBe('poll');
    const pollRest = sent.shift();
    if (!pollRest) throw new Error('Missing poll continuation');
    expect(pollRest.poll).toBe(true);
    const pollTail = randomUUID();
    await job.run(pollRest, ctx(pollTail) as never);
    expect(await queuedKind(pollTail)).toBe('poll');

    /*
     * A manual re-walk that moves the cursor while a poll chain is between
     * pages: the chain's next continuation reads the stored cursor, which is
     * the re-walk's history now, not what the poll left. It is history, and
     * so is the rest of that walk.
     */
    const last = sent.shift();
    if (!last) throw new Error('Missing the poll chain’s last page');
    await job.run(last, ctx(randomUUID()) as never);
    expect(sent).toEqual([]);
    const nextPoll = randomUUID();
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
      ctx(nextPoll) as never,
    );
    expect(await queuedKind(nextPoll)).toBe('poll');
    const pending = sent.shift();
    if (!pending) throw new Error('Missing poll continuation');
    expect(pending.poll).toBe(true);
    expect(pending.cursor).toEqual({ page: 2 });
    const reset = await runBackfill(
      t.db,
      ws,
      connection.id,
      connector,
      {},
      { cursor: null, pages: 2 },
    );
    expect(reset.nextCursor).toEqual({ page: 3 });
    const moved = randomUUID();
    await job.run(pending, ctx(moved) as never);
    expect(await queuedKind(moved)).toBe('backfill');
  });

  it('routes a tagged reply according to the cursor writer across queued and terminal resumes', async () => {
    const ws = await seedWorkspace(t.system);
    const observed = new Date(Date.now() - 90 * 86_400_000).toISOString();
    let reply: string | undefined;
    let lastPage = 2;
    let connectorSawPoll: boolean | undefined;
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, cursor) => {
        const isRoot = cursor === null;
        if (reply) connectorSawPoll = ctx.pollRun;
        const page = Number((cursor as { page?: number } | null)?.page ?? 1);
        return {
          fragments: [],
          activities:
            isRoot || reply
              ? [
                  {
                    source: 'gradual',
                    connectionId: ctx.connectionId,
                    identityExternalId: 'author',
                    externalId: isRoot ? 'root' : String(reply),
                    type: isRoot ? 'gradual.forum_post_created' : 'gradual.forum_comment_created',
                    occurredAt: observed,
                    payload: { thread_ref: 'escalated' },
                  },
                ]
              : [],
          nextCursor: page < lastPage ? { page: page + 1 } : null,
          stats: {},
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    await runBackfill(t.db, ws, connection.id, connector, {});
    await t.db.tenant(ws, async (tx) => {
      const [root] = await tx.select().from(schema.activityEvents);
      if (!root) throw new Error('Missing conversation root');
      await createTag(tx, { name: 'escalate' });
      await createRoutingRule(tx, {
        name: 'Escalations',
        source: 'gradual',
        eventTypes: [],
        filter: { activity_tags: ['escalate'] },
        destinationConnectionId: await seedConnection(tx, 'slack'),
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      await tagActivity(tx, { eventId: root.id, tag: 'escalate' });
    });
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const sent: BackfillPagePayload[] = [];
    const ctx = (): JobContext => ({
      db: t.db,
      jobName: job.name,
      jobId: randomUUID(),
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job, payload) => {
        sent.push(BackfillPagePayload.parse(payload));
        return randomUUID();
      },
    });
    const scenarios = [
      { writer: 'queued poll', live: true },
      { writer: 'legacy queued poll', live: true },
      { writer: 'legacy unknown', live: false },
      { writer: 'terminal resumes', live: true },
      { writer: 'explicit page', live: false },
      { writer: 'terminal restart', live: false },
      { writer: 'queued restart', live: false },
    ] as const;
    for (const { writer, live } of scenarios) {
      reply = undefined;
      connectorSawPoll = undefined;
      lastPage = 2;
      await job.run(
        { workspaceId: ws, connectionId: connection.id, scheduled: true, deferrals: 0 },
        ctx(),
      );
      const continuation = BackfillPagePayload.parse(sent.shift());
      expect(continuation).toMatchObject({ poll: true, cursor: { page: 2 } });
      if (writer === 'explicit page') {
        lastPage = 3;
        const explicit = await runBackfill(
          t.db,
          ws,
          connection.id,
          connector,
          {},
          { cursor: continuation.cursor, pages: 1 },
        );
        expect(explicit.nextCursor).toEqual({ page: 3 });
      }
      if (writer === 'terminal resumes') {
        lastPage = 4;
        for (const next of [3, 4]) {
          // Each operator picks up the stored cursor with `ingest --pages 1`.
          const middle = await runBackfill(t.db, ws, connection.id, connector, {}, { pages: 1 });
          expect(middle.nextCursor).toEqual({ page: next });
          if (!middle.ingestRunId) throw new Error('Missing operator resume');
          const runId = middle.ingestRunId;
          const [run] = await t.db.tenant(ws, (tx) =>
            tx
              .select({ kind: schema.ingestRuns.kind })
              .from(schema.ingestRuns)
              .where(eq(schema.ingestRuns.id, runId)),
          );
          expect(run?.kind).toBe('poll');
        }
      }
      if (writer === 'terminal restart') {
        const rewalk = await runBackfill(
          t.db,
          ws,
          connection.id,
          connector,
          {},
          { cursor: null, pages: 1 },
        );
        expect(rewalk.nextCursor).toEqual(continuation.cursor);
      }
      if (writer === 'queued restart')
        await job.run(
          { workspaceId: ws, connectionId: connection.id, cursor: null, pages: 1, deferrals: 0 },
          ctx(),
        );
      if (writer === 'legacy queued poll' || writer === 'legacy unknown')
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({
              cursorRunId: null,
              // An intervening webhook can move the timestamp away from the page receipt.
              ...(writer === 'legacy unknown'
                ? { lastSuccessAt: new Date(Date.now() + 60_000) }
                : {}),
            })
            .where(eq(schema.connections.id, connection.id)),
        );
      reply = writer;
      await job.run(continuation, ctx());
      const routed = await t.db.tenant(ws, async (tx) => {
        const [event] = await tx
          .select({ id: schema.activityEvents.id, kind: schema.ingestRuns.kind })
          .from(schema.activityEvents)
          .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId))
          .where(eq(schema.activityEvents.externalId, writer));
        if (!event) throw new Error('Missing committed reply');
        return { kind: event.kind, sent: (await evaluateActivity(tx, event.id)).created.length };
      });
      expect(connectorSawPoll).toBe(live);
      expect(routed).toEqual(live ? { kind: 'poll', sent: 1 } : { kind: 'backfill', sent: 0 });
    }
  });

  /**
   * Workers can receive page payloads from a newer release during a rolling
   * deploy. Unknown flags are dropped, and absent flags mean history, so
   * the walk can continue as a backfill rather than exhausting its retries.
   */
  it('accepts a page payload carrying a flag from a newer release, as history', async () => {
    const ws = await seedWorkspace(t.system),
      connector = fixture();
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const payload = BackfillPagePayload.parse({
      workspaceId: ws,
      connectionId: connection.id,
      deferrals: 0,
      scheduled: true,
      flagFromANewerRelease: true,
    });
    expect(payload).not.toHaveProperty('flagFromANewerRelease');
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const jobId = randomUUID();
    await job.run(payload, {
      db: t.db,
      now: () => new Date(),
      jobId,
      enqueue: async () => randomUUID(),
    } as never);
    const [run] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ kind: schema.ingestRuns.kind })
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.queuedPageId, jobId)),
    );
    expect(run?.kind).toBe('backfill');
  });

  /**
   * A poll chain stopped between pages leaves its cursor on the connection.
   * The scheduler or terminal resumes that poll using the kind from the run
   * that left the cursor, so live replies retain their tag-gate eligibility.
   */
  it('resumes a poll chain killed mid-walk as a poll, and a re-walk left mid-history as backfill', async () => {
    const ws = await seedWorkspace(t.system);
    let failOnPage: number | undefined;
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx, cursor) => {
        const page = Number((cursor as { page?: number } | null)?.page ?? 1);
        if (page === failOnPage) throw new Error('worker killed mid-walk');
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: page < 3 ? { page: page + 1 } : null,
          pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const kindOf = async (id: string | null) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.id, id as string)),
        )
      )[0]?.kind;
    const queuedKind = async (jobId: string) =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ kind: schema.ingestRuns.kind })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.queuedPageId, jobId)),
        )
      )[0]?.kind;
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const sent: BackfillPagePayload[] = [];
    const ctx = (jobId: string) => ({
      db: t.db,
      now: () => new Date(),
      jobId,
      enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
        sent.push(payload);
        return randomUUID();
      },
    });
    const scheduledHead = async () => {
      const id = randomUUID();
      await job.run(
        { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
        ctx(id) as never,
      );
      return id;
    };
    /** Run the chain's next page with page 2 failing, then drop it: out of retries. */
    const killChain = async () => {
      const rest = sent.shift();
      if (!rest) throw new Error('Missing continuation');
      expect(rest.poll).toBe(true);
      failOnPage = 2;
      await expect(job.run(rest, ctx(randomUUID()) as never)).rejects.toThrow();
      failOnPage = undefined;
    };

    const initial = await runBackfill(t.db, ws, connection.id, connector, {}, { scheduled: true });
    expect(initial.done).toBe(true);
    // A poll begins its own walk, commits its first page, and dies on the second.
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    await killChain();
    // The scheduler's next head resumes it: still a poll, and so is the rest.
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    const rest = sent.shift();
    if (!rest) throw new Error('Missing continuation');
    expect(rest.poll).toBe(true);
    const tail = randomUUID();
    await job.run(rest, ctx(tail) as never);
    expect(await queuedKind(tail)).toBe('poll');
    expect(sent).toEqual([]);

    // Killed again, and a webhook is processed on the connection before the
    // next head: `processInbound` writes `last_success_at` too, so the
    // instant it holds is no longer the one the poll's page committed at.
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    await killChain();
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastSuccessAt: new Date(Date.now() + 1000) })
        .where(eq(schema.connections.id, connection.id)),
    );
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    const afterWebhook = sent.shift();
    if (!afterWebhook) throw new Error('Missing continuation');
    expect(afterWebhook.poll).toBe(true);
    await job.run(afterWebhook, ctx(randomUUID()) as never);
    expect(sent).toEqual([]);

    // REST/MCP run_backfill also resumes the stored poll cursor. Its later
    // pages keep that run kind even though this is not a scheduled job.
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    await killChain();
    const explicit = randomUUID();
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0 },
      ctx(explicit) as never,
    );
    expect(await queuedKind(explicit)).toBe('poll');
    const explicitTail = sent.shift();
    if (!explicitTail) throw new Error('Missing explicit continuation');
    expect(explicitTail.scheduled).toBeUndefined();
    expect(explicitTail.poll).toBe(true);
    const explicitTailId = randomUUID();
    await job.run(explicitTail, ctx(explicitTailId) as never);
    expect(await queuedKind(explicitTailId)).toBe('poll');
    expect(sent).toEqual([]);

    // Killed again, and resumed at a terminal instead: still the poll's walk.
    expect(await queuedKind(await scheduledHead())).toBe('poll');
    await killChain();
    const manual = await runBackfill(t.db, ws, connection.id, connector, {});
    expect(manual.done).toBe(true);
    expect(await kindOf(manual.ingestRunId)).toBe('poll');

    // A re-walk left mid-history is history whoever resumes it.
    const rewalk = await runBackfill(
      t.db,
      ws,
      connection.id,
      connector,
      {},
      { cursor: null, pages: 1 },
    );
    expect(await kindOf(rewalk.ingestRunId)).toBe('backfill');
    const resumed = await runBackfill(t.db, ws, connection.id, connector, {}, { pages: 1 });
    expect(await kindOf(resumed.ingestRunId)).toBe('backfill');
    expect(await queuedKind(await scheduledHead())).toBe('backfill');
  });

  it('cancels scheduled continuations after opt-out while allowing explicit queued imports', async () => {
    const ws = await seedWorkspace(t.system);
    let reads = 0;
    const connector: Connector = {
      ...fixture(),
      backfill: async (ctx) => {
        reads++;
        const count = Number(ctx.pieceStore?.count ?? 0) + 1;
        return {
          fragments: [],
          activities: [],
          stats: {},
          nextCursor: count === 1 ? { page: 2 } : null,
          pieceStore: { count },
        };
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'gradual', config: {} }, connector),
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    let continuation: BackfillPagePayload | undefined;
    const ctx = {
      db: t.db,
      now: () => new Date(),
      jobId: randomUUID(),
      enqueue: async (_job: unknown, payload: BackfillPagePayload) => {
        continuation = payload;
        return randomUUID();
      },
    };
    await job.run(
      { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
      ctx as never,
    );
    expect(continuation?.scheduled).toBe(true);
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { enabled: false },
        connectorFor: () => connector,
      }),
    );
    if (!continuation) throw new Error('Missing continuation');
    await job.run(continuation, { ...ctx, jobId: randomUUID() } as never);
    expect(reads).toBe(1);
    await job.run({ ...continuation, scheduled: false }, { ...ctx, jobId: randomUUID() } as never);
    expect(reads).toBe(2);
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).store).toEqual({
      count: 2,
    });
  });

  it.each(['paused'] as const)(
    'runs an explicit queued import while %s, as the terminal one does',
    async (status) => {
      // `run_backfill`, REST backfill and `ingest --enqueue` queue the same walk
      // as terminal ingest. Explicit requests must run even on stopped sources;
      // only the scheduler’s automatic pages honour the stopped status.
      const ws = await seedWorkspace(t.system);
      let reads = 0;
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          reads++;
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        },
      };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, connection.id)),
      );
      const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
      const ctx = {
        db: t.db,
        now: () => new Date(),
        jobId: randomUUID(),
        enqueue: async () => randomUUID(),
      };
      // The scheduler's page is automatic, and stops.
      await job.run(
        { workspaceId: ws, connectionId: connection.id, deferrals: 0, scheduled: true },
        ctx as never,
      );
      expect(reads).toBe(0);
      // The person's page is explicit, and runs, leaving the status alone.
      await job.run({ workspaceId: ws, connectionId: connection.id, deferrals: 0 }, {
        ...ctx,
        jobId: randomUUID(),
      } as never);
      expect(reads).toBe(1);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
      );
      expect(row?.status).toBe(status);
    },
  );

  it.each(['disconnected', 'needs_reauth'] as const)(
    'refuses an explicit backfill up front while %s, queued or at a terminal (L8)',
    async (status) => {
      const ws = await seedWorkspace(t.system);
      let reads = 0;
      const connector: Connector = {
        ...fixture(),
        backfill: async () => {
          reads++;
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        },
      };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'gradual', config: {} }, connector),
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status })
          .where(eq(schema.connections.id, connection.id)),
      );
      // Queued: refused before anything is enqueued, with the repair.
      await expect(
        validateBackfill(
          (fn) => t.db.tenant(ws, fn),
          { id: connection.id },
          () => connector,
        ),
      ).rejects.toBeInstanceOf(ConnectionNeedsReconnectError);
      // At a terminal: the same refusal, not a failure later inside the walk.
      await expect(
        runBackfill(t.db, ws, connection.id, connector, {}, { pages: 1 }),
      ).rejects.toBeInstanceOf(ConnectionNeedsReconnectError);
      expect(reads).toBe(0);
    },
  );
});
