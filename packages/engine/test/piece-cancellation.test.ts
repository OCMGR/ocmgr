/**
 * A deploy aborts a job's piece call. Whichever side of the slot the call was on,
 * the source and the sink have done nothing wrong: nothing here may read as a
 * failure, and every piece of work must come back on its own.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceCapacity, pieceMapping } from '@ocmgr/pieces-host';
import type { PieceOutcome } from '@ocmgr/pieces-runner';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { createConnection } from '../src/connections.js';
import { setCredentials } from '../src/credentials.js';
import { type PieceJobRuntime, pieceJobs } from '../src/piece-jobs.js';
import { createSink, updateSink } from '../src/sinks/index.js';
import { sinkJobs } from '../src/sinks-jobs.js';

const CANCELLED = /worker stopped|ran out of time/;
/** A record the next read must refresh, which a stopping job then may not start. */
const NEEDS_REFRESH = {
  clientId: 'client',
  clientSecret: 'secret',
  access_token: 'old',
  refresh_token: 'refresh',
  expires_at: '2020-01-01T00:00:00Z',
};
type Seam = NonNullable<PieceJobRuntime['invoke']>;

/** Stands in for a running child: it ends when killed, and not otherwise. */
function runningChild() {
  const controller = new AbortController();
  const calls: unknown[] = [];
  const invoke = (async (
    _mapping: unknown,
    invocation: unknown,
    _timeout: unknown,
    signal?: AbortSignal,
  ): Promise<PieceOutcome | { ok: false; error: 'cancelled'; dispatched: true }> => {
    calls.push(invocation);
    // A child that is never killed must fail the assertion rather than hang.
    if (!signal) return { ok: false, error: 'failed' };
    return new Promise((resolve) => {
      signal.addEventListener(
        'abort',
        () => resolve({ ok: false, error: 'cancelled', dispatched: true }),
        {
          once: true,
        },
      );
      controller.abort();
    });
  }) as unknown as Seam;
  return { controller, invoke, calls };
}

const waiters = () => (pieceCapacity as unknown as { waiting: unknown[] }).waiting.length;

/** Holds the one slot, so the call under test can only queue, then aborts it there. */
async function asWaiter<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const release = await pieceCapacity.acquire();
  const controller = new AbortController();
  try {
    const before = waiters();
    const run = start(controller.signal);
    await vi.waitFor(() => expect(waiters()).toBeGreaterThan(before), { timeout: 5000 });
    controller.abort();
    // Still queued two seconds after the abort is the defect, not a slow test.
    return await Promise.race([
      run,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('the waiter kept its place')), 2000),
      ),
    ]);
  } finally {
    release?.();
  }
}

describe.skipIf(databaseUrl() === null)('cancelling a piece call', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `cancel:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  afterEach(() => vi.restoreAllMocks());

  const jobContext = (signal: AbortSignal, enqueued: unknown[][] = []) =>
    ({
      db: t.db,
      now: () => new Date(),
      jobId: randomUUID(),
      signal,
      log: () => {},
      enqueue: async (...args: unknown[]) => {
        enqueued.push(args);
        return randomUUID();
      },
    }) as never;

  describe('a poll', () => {
    const mapping = pieceMapping('youtube');
    const seed = async (invoke?: Seam) => {
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(mapping) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:youtube',
            config: { uploads_playlist: `UU${'a'.repeat(22)}` },
            credentials: { access_token: 'test-token' },
          },
          connector,
        ),
      );
      const { poll } = pieceJobs({
        connectorFor: () => connector,
        mappingFor: () => mapping,
        dispatch: async () => {},
        ...(invoke ? { invoke } : {}),
      } as PieceJobRuntime);
      return { ws, connection, poll };
    };
    const expectUntouched = async (ws: string, connectionId: string) => {
      const state = await t.db.tenant(ws, async (tx) => ({
        piece: (
          await tx
            .select()
            .from(schema.pieceStates)
            .where(eq(schema.pieceStates.connectionId, connectionId))
        )[0],
        connection: (
          await tx.select().from(schema.connections).where(eq(schema.connections.id, connectionId))
        )[0],
      }));
      // No claim about credentials or capacity, and the sweep brings it back.
      expect(state.piece?.lastError).toBeNull();
      expect(state.connection?.status).toBe('active');
      expect(state.piece?.nextPollAt.getTime()).toBeGreaterThan(Date.now());
      expect(state.piece?.nextPollAt.getTime()).toBeLessThanOrEqual(Date.now() + 61_000);
    };
    it('leaves no failure behind when its running child is killed', async () => {
      const child = runningChild();
      const { ws, connection, poll } = await seed(child.invoke);
      await poll.run(
        { workspaceId: ws, connectionId: connection.id } as never,
        jobContext(child.controller.signal),
      );
      expect(child.calls).toHaveLength(1);
      await expectUntouched(ws, connection.id);
    });
    it('leaves no failure behind when it is removed from the queue', async () => {
      const { ws, connection, poll } = await seed();
      await asWaiter((signal) =>
        poll.run({ workspaceId: ws, connectionId: connection.id } as never, jobContext(signal)),
      );
      await expectUntouched(ws, connection.id);
    });
    it('leaves no failure behind when a stop comes before its token refresh', async () => {
      const { ws, connection, poll } = await seed();
      await t.db.tenant(ws, (tx) => setCredentials(tx, connection.id, NEEDS_REFRESH));
      await poll.run(
        { workspaceId: ws, connectionId: connection.id } as never,
        jobContext(AbortSignal.abort()),
      );
      await expectUntouched(ws, connection.id);
    });
  });

  describe('a sink delivery', () => {
    const hubspot = pieceMapping('hubspot');
    const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
    const seed = async (invoke?: Seam) => {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:hubspot',
            config: { connector: 'piece:hubspot' },
            credentials: { access_token: 'ht-test' },
          },
          connectorFor(),
        ),
      );
      const { delivery, sink } = await t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('fixture');
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: member.id, attrs: { name: 'Ada', email: 'ada@acme.io' } });
        const created = await createSink(tx, {
          name: 'Cancelled → HubSpot',
          mapping: 'hubspot',
          connectionId: connection.id,
        });
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, created.id));
        await updateSink(tx, created.id, { enabled: true });
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: created.id,
            memberId: member.id,
            eventId: randomUUID(),
            action: 'upsert',
          })
          .returning();
        if (!row) throw new Error('fixture');
        return { delivery: row, sink: created };
      });
      const jobs = sinkJobs({ connectorFor, ...(invoke ? { invoke } : {}) } as never);
      return { ws, delivery, sink, jobs };
    };
    const expectRefunded = async (
      ws: string,
      id: string,
      enqueued: unknown[][],
      dispatched: boolean,
    ) => {
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      );
      expect(row).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      const history = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'sink.delivery_interrupted')),
      );
      expect(history.map((entry) => (entry.subjects as { deliveryId: string }).deliveryId)).toEqual(
        dispatched ? [id] : [],
      );
      expect(row?.lastError).toMatch(CANCELLED);
      expect(row?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
      // The job asks to come back, rather than leaving it to a later sweep alone.
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]?.[1]).toMatchObject({ deliveryId: id });
    };
    it('spends no attempt when a write is killed', async () => {
      const child = runningChild();
      const { ws, delivery, jobs } = await seed(child.invoke);
      const enqueued: unknown[][] = [];
      await jobs.deliver.run(
        { workspaceId: ws, deliveryId: delivery.id } as never,
        jobContext(child.controller.signal, enqueued),
      );
      expect(child.calls).toHaveLength(1);
      await expectRefunded(ws, delivery.id, enqueued, true);
    });
    it('spends no attempt when it is removed from the queue', async () => {
      const { ws, delivery, jobs } = await seed();
      const enqueued: unknown[][] = [];
      await asWaiter((signal) =>
        jobs.deliver.run(
          { workspaceId: ws, deliveryId: delivery.id } as never,
          jobContext(signal, enqueued),
        ),
      );
      await expectRefunded(ws, delivery.id, enqueued, false);
    });
    it('spends no attempt when a stop comes before its token refresh', async () => {
      const { ws, delivery, sink, jobs } = await seed();
      await t.db.tenant(ws, (tx) =>
        setCredentials(tx, sink.connectionId, NEEDS_REFRESH, {
          preserveSinkVerification: true,
        }),
      );
      await jobs.deliver.run(
        { workspaceId: ws, deliveryId: delivery.id } as never,
        jobContext(AbortSignal.abort()),
      );
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, delivery.id)),
      );
      expect(row).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      expect(row?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    });
    it('lets a write it was already making finish, and records it as sent', async () => {
      const controller = new AbortController();
      const invoke = (async (
        _mapping: unknown,
        _invocation: unknown,
        _timeout: unknown,
        kill?: AbortSignal,
      ) => {
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(kill?.aborted).toBe(false);
        return { ok: true, result: { status: 200, body: { results: [{ id: '9' }] } }, store: {} };
      }) as unknown as Seam;
      const { ws, delivery, jobs } = await seed(invoke);
      await jobs.deliver.run(
        { workspaceId: ws, deliveryId: delivery.id } as never,
        jobContext(controller.signal),
      );
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, delivery.id)),
      );
      expect(row?.status).toBe('sent');
    });
  });

  describe('a backfill page', () => {
    const mapping = pieceMapping('youtube');
    it('defers a piece page, blaming nothing, and re-queues it', async () => {
      const child = runningChild();
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(mapping, { invoke: child.invoke as never });
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:youtube',
            config: { uploads_playlist: `UU${'a'.repeat(22)}` },
            credentials: { access_token: 'test-token' },
          },
          connector as unknown as Connector,
        ),
      );
      const job = backfillPageJob({
        name: 'piece.backfill',
        connectorFor: () => connector as unknown as Connector,
        credentialsFor: () => ({ access_token: 'test-token' }),
      });
      const enqueued: unknown[][] = [];
      await job.run(
        { workspaceId: ws, connectionId: connection.id, deferrals: 8 } as never,
        jobContext(child.controller.signal, enqueued),
      );
      expect(child.calls).toHaveLength(1);
      expect(enqueued).toHaveLength(1);
      // It did not spend a deferral: those bound a vendor saying no.
      expect(enqueued[0]?.[1]).toMatchObject({ deferrals: 8 });
      const state = await t.db.tenant(ws, async (tx) => ({
        connection: (await tx.select().from(schema.connections))[0],
        runs: await tx.select().from(schema.ingestRuns),
        events: await tx.select().from(schema.outboundEvents),
      }));
      expect(state.connection?.status).toBe('active');
      expect(state.runs.map((run) => run.status)).toEqual(['deferred']);
      expect(state.events.filter((event) => event.topic === 'connection.unhealthy')).toEqual([]);
    });
    it('re-queues a page when a stop comes before its token refresh, spending no deferral', async () => {
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(mapping);
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:youtube',
            config: { uploads_playlist: `UU${'a'.repeat(22)}` },
            credentials: NEEDS_REFRESH,
          },
          connector as unknown as Connector,
        ),
      );
      const job = backfillPageJob({
        name: 'piece.backfill',
        connectorFor: () => connector as unknown as Connector,
        credentialsFor: () => ({}),
      });
      const enqueued: unknown[][] = [];
      await job.run(
        { workspaceId: ws, connectionId: connection.id, deferrals: 8 } as never,
        jobContext(AbortSignal.abort(), enqueued),
      );
      expect(enqueued[0]?.[1]).toMatchObject({ deferrals: 8 });
      const [row] = await t.db.tenant(ws, (tx) => tx.select().from(schema.connections));
      expect(row?.status).toBe('active');
    });
    it('never hands the signal to a native connector', async () => {
      const ws = await seedWorkspace(t.system);
      const seen: unknown[] = [];
      const native = {
        ...(createPieceConnector(mapping) as unknown as Connector),
        name: 'gradual',
        source: 'gradual',
        durableState: false,
        configSchema: z.object({}).loose(),
        backfill: async (ctx: { signal?: AbortSignal }) => {
          seen.push(ctx.signal);
          return { fragments: [], activities: [], stats: {}, nextCursor: null };
        },
      } as unknown as Connector;
      const connection = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({ kind: 'gradual', name: 'gradual', config: {} })
          .returning();
        if (!row) throw new Error('fixture');
        return row;
      });
      const job = backfillPageJob({ connectorFor: () => native, credentialsFor: () => ({}) });
      await job.run(
        { workspaceId: ws, connectionId: connection.id, deferrals: 0 } as never,
        jobContext(new AbortController().signal),
      );
      expect(seen).toEqual([undefined]);
    });
  });
});
