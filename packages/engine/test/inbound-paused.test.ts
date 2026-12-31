/**
 * Pausing a connection stops automatic inbound processing without refusing
 * intake. Live and history pushes wait with source deliveries.
 * Manual activity, a compatibility push and a replay are explicit and go.
 */
import type { Connector } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionActivated } from '../src/connection-activation.js';
import { updateConnection } from '../src/connections.js';
import { STOPPED_DELIVERY } from '../src/constants.js';
import {
  deferStoppedInbound,
  getInbound,
  type InboundPrepare,
  pendingInbound,
  processInbound,
  pushSourceData,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { inboundJobs } from '../src/inbound-jobs.js';
import { readPieceStore } from '../src/piece-store.js';

const stub = {
  name: 'github',
  source: 'github',
  runKind: 'backfill',
  configSchema: z.object({}).passthrough(),
  setup: { inputs: [], humanSteps: [], verify: { description: 'stand-in' } },
} as unknown as Connector;

describe.skipIf(databaseUrl() === null)('automatic inbound processing respects pause', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function fixture(kind: 'github' | 'generic' = 'github') {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, kind);
      if (kind === 'github')
        await tx
          .update(schema.connections)
          .set({ config: { org: 'fixture' } })
          .where(eq(schema.connections.id, id));
      return id;
    });
    const payload = {
      source: 'signed webhook',
      ...(kind === 'github' ? { repository: { full_name: 'fixture/selected', fork: false } } : {}),
    };
    const change = (status: (typeof schema.connections.$inferSelect)['status']) =>
      t.db.tenant(ws, (tx) =>
        tx.update(schema.connections).set({ status }).where(eq(schema.connections.id, connection)),
      );
    const receipt = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId: connection,
        raw: Buffer.from(JSON.stringify(payload)),
        verified: true,
      }),
    );
    let now = new Date();
    const prepare = vi.fn<InboundPrepare>(async ({ row, runId }) => ({
      page: {
        fragments: [
          {
            source: 'github',
            connectionId: connection,
            externalId: 'paused-user',
            field: 'name',
            value: 'Paused user',
            verified: false,
            observedAt: row.observedAt.toISOString(),
            ingestRunId: runId,
          },
        ],
        activities: [],
        pieceStore: { cursor: 'next' },
      },
    }));
    const dispatch = vi.fn();
    const jobs = inboundJobs({ prepare, dispatch });
    const ctx = { db: t.db, now: () => now, log: () => {}, enqueue: vi.fn() } as never;
    const run = (id = receipt.inbound_event_id) => jobs.process.run({ workspaceId: ws, id }, ctx);
    const detail = (id = receipt.inbound_event_id) => t.db.tenant(ws, (tx) => getInbound(tx, id));
    // A paused connection is resumed by an update; one that cannot
    // authenticate only by a reconnect, which writes the status itself and
    // releases what was held (updateConnection refuses to resume it).
    const resume = () =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ status: schema.connections.status })
          .from(schema.connections)
          .where(eq(schema.connections.id, connection));
        if (row?.status === 'paused')
          return updateConnection(tx, {
            connectionId: connection,
            config: {},
            status: 'active',
            connectorFor: () => ({ ...stub, name: kind, source: kind }),
          });
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, connection));
        return connectionActivated(tx, connection);
      });
    const advance = (milliseconds = 60_001) => {
      now = new Date(now.getTime() + milliseconds);
    };
    return {
      ws,
      connection,
      payload,
      receipt,
      change,
      prepare,
      dispatch,
      run,
      detail,
      advance,
      resume,
      now: () => now,
    };
  }

  it.each(['paused', 'disconnected', 'needs_reauth'] as const)(
    'retains accepted verified webhook bytes while %s and processes once after the hold',
    async (status) => {
      const f = await fixture();
      await f.change(status);
      await f.run();
      expect(f.prepare).not.toHaveBeenCalled();
      expect(f.dispatch).not.toHaveBeenCalled();
      expect(await f.detail()).toMatchObject({
        status: 'received',
        ingestRunId: null,
        error: STOPPED_DELIVERY,
      });
      const [row] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, f.receipt.inbound_event_id)),
      );
      expect(row?.payload).toEqual(f.payload);
      expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, f.now()))).not.toContainEqual({
        workspaceId: f.ws,
        id: f.receipt.inbound_event_id,
      });
      await f.resume();
      await f.run();
      await f.run();
      expect(f.prepare).toHaveBeenCalledTimes(1);
      expect(f.dispatch).toHaveBeenCalledTimes(1);
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations))).toHaveLength(
        1,
      );
    },
  );

  it('holds a paused receipt until the connection is active, however long that is (M4)', async () => {
    const f = await fixture();
    await f.change('paused');
    await f.run();
    expect((await f.detail()).nextAttemptAt).toBeNull();
    // A day later it is still not due: nothing looks at it while it waits.
    f.advance(86_400_000);
    expect(await t.db.tenant(f.ws, (tx) => pendingInbound(tx, 1000, f.now()))).not.toContainEqual({
      workspaceId: f.ws,
      id: f.receipt.inbound_event_id,
    });
    await f.resume();
    expect(await t.db.tenant(f.ws, (tx) => pendingInbound(tx, 1000, f.now()))).toContainEqual({
      workspaceId: f.ws,
      id: f.receipt.inbound_event_id,
    });
    await f.run();
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it('still releases a held receipt erased while its connection was stopped', async () => {
    // The erasure trigger clears free-text errors, but must keep the hold
    // marker used by resume. Clearing it would strand the row with a
    // year-9999 retry until the 30-day sweep.
    const f = await fixture();
    await f.change('paused');
    await f.run();
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('app.workspace_id', $1, true)`, [f.ws]);
      const erased = await client.query(
        `update inbound_events set payload = null, raw_payload = null, redacted_at = now()
          where id = $1 returning error`,
        [f.receipt.inbound_event_id],
      );
      await client.query('commit');
      expect(erased.rows).toEqual([{ error: STOPPED_DELIVERY }]);
    } finally {
      client.release();
    }
    expect((await f.detail()).nextAttemptAt).toBeNull();
    await f.resume();
    expect(await t.db.tenant(f.ws, (tx) => pendingInbound(tx, 1000, f.now()))).toContainEqual({
      workspaceId: f.ws,
      id: f.receipt.inbound_event_id,
    });
  });

  it('keeps a stopped connection’s backlog out of every recovery batch (M4)', async () => {
    // Held rows must not come due while paused: an oldest-first sweep of a
    // large held backlog would delay healthy receipts.
    const f = await fixture();
    await f.change('paused');
    const held = 1500;
    await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`insert into inbound_events(connection_id, provider_event_id, verified, status, received_at, raw_payload, payload)
        select ${f.connection}::uuid, 'held-' || n, true, 'received', now() - interval '1 hour',
               convert_to('{}', 'utf8'), '{}'::jsonb
        from generate_series(1, ${held}) n`),
    );
    const ids = (
      await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ id: schema.inboundEvents.id })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.connectionId, f.connection)),
      )
    ).map((r) => r.id);
    for (const id of ids) await f.run(id);
    expect(f.prepare).not.toHaveBeenCalled();
    const healthy = await fixture();
    f.advance(20 * 60_000);
    const due = await t.db.tenant(healthy.ws, async () =>
      t.db.sweeper((tx) => pendingInbound(tx, 1000, f.now())),
    );
    expect(due).toContainEqual({ workspaceId: healthy.ws, id: healthy.receipt.inbound_event_id });
    expect(due.filter((row) => row.workspaceId === f.ws)).toEqual([]);
  }, 300_000);

  it('releases a receipt held while a resume committed in between (M4)', async () => {
    // The status the job loaded before the hold is stale by the time it
    // holds; a resume that committed in between must not leave it held.
    const f = await fixture();
    await f.change('paused');
    let calls = 0;
    const db = {
      ...t.db,
      tenant: async (workspace: string, fn: (tx: never) => unknown) => {
        // The first transaction loads the receipt and its paused connection;
        // the resume commits before the second, which is the hold.
        calls += 1;
        if (calls === 2)
          await t.db.tenant(f.ws, async (tx) => {
            await tx
              .update(schema.connections)
              .set({ status: 'active' })
              .where(eq(schema.connections.id, f.connection));
            await connectionActivated(tx, f.connection);
          });
        return t.db.tenant(workspace, fn as never);
      },
    } as unknown as TenantDb;
    await processInbound(db, f.ws, f.receipt.inbound_event_id, f.prepare);
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect((await f.detail()).status).toBe('processed');
  });

  it.each(['a stopping worker', 'a Retry-After'] as const)(
    'still releases a held receipt after a late duplicate job meets %s',
    async (late) => {
      const f = await fixture();
      const id = f.receipt.inbound_event_id;
      const hold = async () => {
        await f.change('paused');
        await f.run();
      };
      if (late === 'a stopping worker') {
        await hold();
        await deferStoppedInbound(t.db, f.ws, id, f.now);
      } else {
        // The duplicate was already preparing when the pause held the receipt.
        f.prepare.mockImplementationOnce(async () => {
          await hold();
          throw Object.assign(new Error('slow down'), { retryAfterSeconds: 60 });
        });
        await f.run();
      }
      expect(await f.detail()).toMatchObject({ status: 'received', error: STOPPED_DELIVERY });
      await f.resume();
      expect(await t.db.tenant(f.ws, (tx) => pendingInbound(tx, 1000, f.now()))).toContainEqual({
        workspaceId: f.ws,
        id,
      });
    },
  );

  it('leaves a delivery failed when another job gave up on it before the hold', async () => {
    const f = await fixture();
    await f.change('paused');
    let calls = 0;
    const db = {
      ...t.db,
      tenant: async (workspace: string, fn: (tx: never) => unknown) => {
        // The first transaction loads the receipt; the second one holds it.
        calls += 1;
        if (calls === 2)
          await t.db.tenant(f.ws, (tx) =>
            tx.update(schema.inboundEvents).set({ status: 'failed', error: 'Gave up' }),
          );
        return t.db.tenant(workspace, fn as never);
      },
    } as unknown as TenantDb;
    await processInbound(db, f.ws, f.receipt.inbound_event_id, f.prepare);
    expect(calls).toBeGreaterThan(1);
    expect(await f.detail()).toMatchObject({ status: 'failed', error: 'Gave up' });
  });

  it('defers an in-flight result without committing observations or piece checkpoints', async () => {
    const f = await fixture();
    let reached!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realPrepare = f.prepare.getMockImplementation();
    if (!realPrepare) throw new Error('Missing fixture prepare');
    f.prepare.mockImplementationOnce(async (input) => {
      reached();
      await gate;
      return realPrepare(input);
    });
    const processing = f.run();
    try {
      await entered;
      await f.change('paused');
      release();
      await processing;
      expect(await f.detail()).toMatchObject({ status: 'received', ingestRunId: null });
      expect(f.dispatch).not.toHaveBeenCalled();
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations))).toEqual([]);
      expect(await t.db.tenant(f.ws, (tx) => readPieceStore(tx, f.connection))).toMatchObject({
        revision: 0,
        store: {},
      });
      await f.resume();
      await f.run();
      expect(f.dispatch).toHaveBeenCalledTimes(1);
      expect(await t.db.tenant(f.ws, (tx) => readPieceStore(tx, f.connection))).toMatchObject({
        revision: 1,
        store: { cursor: 'next' },
      });
    } finally {
      release();
      await processing.catch(() => {});
    }
  });

  it('recovers already committed effects after pause without preparing again', async () => {
    const f = await fixture();
    await processInbound(t.db, f.ws, f.receipt.inbound_event_id, f.prepare);
    await f.change('paused');
    await f.run();
    expect(f.prepare).toHaveBeenCalledTimes(1);
    expect(f.dispatch).toHaveBeenCalledTimes(1);
    expect((await f.detail()).dispatchedAt).not.toBeNull();
  });

  it('persists the hosting pause backoff and keeps the same singleton key for each deferral', async () => {
    const f = await fixture();
    await pauseHosting(t);
    const enqueue = vi.fn(async (_job: unknown, _payload: unknown, _options?: unknown) => 'queued');
    const jobs = inboundJobs({ prepare: f.prepare, dispatch: f.dispatch, hosted: true });
    const ctx = { db: t.db, now: f.now, log: () => {}, enqueue } as never;
    const payload = { workspaceId: f.ws, id: f.receipt.inbound_event_id };
    await jobs.process.run(payload, ctx);
    expect((await f.detail()).nextAttemptAt).toBe(
      new Date(f.now().getTime() + 60_000).toISOString(),
    );
    const deferred = enqueue.mock.calls[0]?.[1] as unknown as typeof payload & {
      capDeferrals: number;
    };
    expect(jobs.process.sendOptions?.(deferred).singletonKey).toBe(
      jobs.process.sendOptions?.(payload).singletonKey,
    );
    expect(await t.db.sweeper((tx) => pendingInbound(tx, 1000, f.now()))).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: payload.id })]),
    );
    // A duplicate notification while held must not enqueue another continuation.
    await jobs.process.run(payload, ctx);
    expect(enqueue).toHaveBeenCalledOnce();
    f.advance();
    await jobs.process.run(deferred, ctx);
    expect((await f.detail()).nextAttemptAt).toBe(
      new Date(f.now().getTime() + 120_000).toISOString(),
    );
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it('keeps an explicit replay eligible after its original expires', async () => {
    const f = await fixture();
    await f.change('paused');
    const replay = await t.db.tenant(f.ws, (tx) => replayInbound(tx, f.receipt.inbound_event_id));
    // Retention clears the FK while the reserved replay suffix survives.
    await t.superuser.query('update inbound_events set replayed_from = null where id = $1', [
      replay.inbound_event_id,
    ]);
    await f.run(replay.inbound_event_id);
    expect((await f.detail(replay.inbound_event_id)).status).toBe('processed');
    const [run] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.ingestRuns));
    expect(run?.counts.partialRead).toBe(1);
    expect(f.dispatch).toHaveBeenCalledOnce();
  });

  it('holds history and live pushes until resume, while an explicit replay can run', async () => {
    const f = await fixture('generic');
    await f.change('paused');
    const history = await t.db.tenant(f.ws, (tx) =>
      pushSourceData(tx, {
        id: f.connection,
        payload: { users: [{ id: 'pushed', name: 'Pushed user' }] },
      }),
    );
    expect(await processInbound(t.db, f.ws, history.inbound_event_id)).toBeNull();
    expect(await f.detail(history.inbound_event_id)).toMatchObject({
      status: 'received',
      error: STOPPED_DELIVERY,
    });
    // A live push is processed exactly as a source's delivery is, so it waits
    // with the source's deliveries.
    const live = await t.db.tenant(f.ws, (tx) =>
      pushSourceData(tx, {
        id: f.connection,
        live: true,
        payload: { users: [{ id: 'live', name: 'Live user' }] },
      }),
    );
    expect(await processInbound(t.db, f.ws, live.inbound_event_id)).toBeNull();
    expect(await f.detail(live.inbound_event_id)).toMatchObject({
      status: 'received',
      error: STOPPED_DELIVERY,
    });

    await f.resume();
    expect((await processInbound(t.db, f.ws, history.inbound_event_id))?.identityIds).toHaveLength(
      1,
    );
    expect((await processInbound(t.db, f.ws, live.inbound_event_id))?.identityIds).toHaveLength(1);

    const native = await fixture();
    await native.change('paused');
    await native.run();
    const replay = await t.db.tenant(native.ws, (tx) =>
      replayInbound(tx, native.receipt.inbound_event_id),
    );
    // The pause's hold is not copied to the replay.
    expect((await native.detail(replay.inbound_event_id)).nextAttemptAt).toBeNull();
    await native.run(replay.inbound_event_id);
    expect(native.prepare).toHaveBeenCalledTimes(1);
    expect(native.dispatch).toHaveBeenCalledTimes(1);
    expect((await native.detail()).status).toBe('received');
  });
});
