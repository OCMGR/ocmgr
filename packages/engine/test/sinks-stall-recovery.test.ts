import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition, type Worker } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createSink, deliverSink, recoverSinkDeliveries, type SinkRuntime } from '../src/sinks.js';
import { type SyncDeliverPayload, sinkJobs } from '../src/sinks-jobs.js';

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// Real Postgres claims, fences, recovery, queue uniqueness and destination SQL.
// Only the isolated piece process is replaced: invoke executes its generated
// parameterised query against a separate fixture warehouse table in Postgres 17.
describe.skipIf(databaseUrl() === null)('warehouse stall recovery (xb 2026-12-07)', () => {
  let t: TestDatabase;
  let worker: Worker;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `stall:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    const jobs = sinkJobs({ connectorFor: () => undefined });
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      work: false,
      jobs: Object.values(jobs) as unknown as JobDefinition<never>[],
    });
    await worker.start();
  });
  afterAll(async () => {
    await worker?.stop();
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(followers = 0) {
    const ws = await seedWorkspace(t.system);
    const table = `stall_${ws.replaceAll('-', '')}`;
    const columns = [
      ...new Set([...sinkMappingById('postgres').fields.map((f) => f.to), 'version', 'redacted']),
    ];
    await t.superuser.query(
      `create table "${table}" (${columns
        .map(
          (c) =>
            `"${c}" ${c === 'redacted' ? 'boolean' : 'text'}${c === 'member_id' ? ' primary key' : ''}`,
        )
        .join(', ')})`,
    );
    const connector = createPieceConnector(pieceMapping('postgres'), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { host: 'warehouse.example', database: 'DB', table },
          credentials: { user: 'test', password: 'test' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'stall',
        mapping: 'postgres',
        connectionId: connection.id,
      }),
    );
    const at = new Date();
    const rows = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: at })
        .where(eq(schema.sinks.id, sink.id));
      const members = await tx
        .insert(schema.members)
        .values(Array.from({ length: 2400 - followers }, () => ({})))
        .returning();
      const first = members[0];
      if (!first) throw new Error('Missing member');
      // A head, >200 followers, then unrelated heads: the old LIMIT 200
      // repeatedly returned one subject and never reached the unrelated work.
      const subjects = [
        first,
        ...Array.from({ length: followers }, () => first),
        ...members.slice(1),
      ];
      return tx
        .insert(schema.sinkDeliveries)
        .values(
          subjects.map((member) => ({
            sinkId: sink.id,
            memberId: member.id,
            eventId: randomUUID(),
            action: 'upsert' as const,
            createdAt: new Date(at.getTime() - 60_000),
          })),
        )
        .returning();
    });
    let clock = at;
    const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>(async (_mapping, input) => {
      const result = await t.superuser.query(
        String(input.propsValue.query),
        input.propsValue.args as unknown[],
      );
      return { ok: true, result: result.rows, store: {} };
    });
    const runtime: SinkRuntime = { connectorFor: () => connector, invoke, now: () => clock };
    const jobs = sinkJobs(runtime);
    const ctx: JobContext = {
      db: t.db,
      jobId: 'stall-test',
      jobName: 'sync.deliver',
      now: () => clock,
      log: vi.fn(),
      enqueue: worker.enqueue,
    };
    const payload = (row: (typeof rows)[number]): SyncDeliverPayload => ({
      workspaceId: ws,
      sinkId: sink.id,
      deliveryId: row.id,
      subjectId: row.memberId ?? undefined,
    });
    const read = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.sinkId, sink.id))
          .orderBy(schema.sinkDeliveries.sequence),
      );
    const warehouseCount = async () =>
      Number((await t.superuser.query(`select count(*) from "${table}"`)).rows[0].count);
    const batch = async (
      payloads: SyncDeliverPayload[],
      db = t.db,
      deadline = Date.now() + 180_000,
    ) => {
      const run = jobs.deliver.prepareBatch?.(payloads, deadline);
      if (!run) throw new Error('Missing batch hook');
      return Promise.allSettled(payloads.map((p) => run(p, { ...ctx, db })));
    };
    return {
      ws,
      sink,
      rows,
      runtime,
      jobs,
      ctx,
      payload,
      read,
      invoke,
      warehouseCount,
      batch,
      advance: (ms: number) => {
        clock = new Date(clock.getTime() + ms);
      },
    };
  }

  it('wakes a lost expired head from its follower, without waiting for sync.sweep', async () => {
    const f = await fixture(300);
    const head = f.rows[0],
      follower = f.rows[1];
    if (!head || !follower) throw new Error('Missing deliveries');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          attempts: 1,
          leasedUntil: new Date(f.ctx.now().getTime() - 1_000),
          nextAttemptAt: null,
        })
        .where(eq(schema.sinkDeliveries.id, head.id)),
    );
    // Active leases and persisted backoff remain authoritative. Recovery must
    // never turn an ordinary follower into an early or concurrent vendor call.
    const expired = new Date(f.ctx.now().getTime() - 1_000);
    const future = new Date(f.ctx.now().getTime() + 60_000);
    for (const state of [
      { leasedUntil: future, nextAttemptAt: null },
      { leasedUntil: expired, nextAttemptAt: future },
    ]) {
      await t.db.tenant(f.ws, (tx) =>
        tx.update(schema.sinkDeliveries).set(state).where(eq(schema.sinkDeliveries.id, head.id)),
      );
      const held = await deliverSink(t.db, f.ws, follower.id, f.runtime);
      expect(held).toEqual({ status: 'retry_after', seconds: 60, reason: 'ahead_waiting' });
      expect(f.invoke).not.toHaveBeenCalled();
    }
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ leasedUntil: expired, nextAttemptAt: null })
        .where(eq(schema.sinkDeliveries.id, head.id)),
    );
    // No head job exists. Repeated follower claims used to return only wait:1.
    const waiting = await deliverSink(t.db, f.ws, follower.id, f.runtime);
    expect(waiting).toMatchObject({
      status: 'retry_after',
      seconds: 1,
      reason: 'ahead_expired_lease',
      recoverHead: { deliveryId: head.id },
    });
    expect(await f.warehouseCount()).toBe(0);
    await f.jobs.deliver.run(f.payload(follower), f.ctx);
    const queued = await t.superuser.query(
      `select data from pgboss.job
      where name = 'sync.deliver' and singleton_key = $1 and state = 'created'`,
      [`recover:${head.id}`],
    );
    expect(queued.rows).toHaveLength(1);
    await f.jobs.deliver.run(queued.rows[0].data, f.ctx);
    expect((await f.read())[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect(await f.warehouseCount()).toBe(1);
    // No follower overtakes the head. Once it is settled, state coalescing can proceed.
    await f.jobs.deliver.run(f.payload(follower), f.ctx);
    const winner = f.rows[300];
    if (!winner) throw new Error('Missing winner');
    await f.jobs.deliver.run(f.payload(winner), f.ctx);
    expect((await f.read()).slice(0, 301).every((r) => r.status !== 'pending')).toBe(true);
  });

  it('recovers other heads beyond 200 due followers and bypasses a stale singleton', async () => {
    const f = await fixture(300);
    const head = f.rows[0],
      otherHead = f.rows[301];
    if (!head || !otherHead) throw new Error('Missing heads');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          attempts: 1,
          leasedUntil: new Date(f.ctx.now().getTime() - 1_000),
        })
        .where(eq(schema.sinkDeliveries.id, head.id)),
    );
    // Demonstrate the former selection's starvation, using this real backlog.
    const oldPage = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ id: schema.sinkDeliveries.id })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.status, 'pending'))
        .orderBy(schema.sinkDeliveries.sequence)
        .limit(200),
    );
    expect(oldPage.some((r) => r.id === otherHead.id)).toBe(false);
    const recovered = await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, f.ctx.now()));
    expect(recovered).toHaveLength(200);
    expect(recovered.map((r) => r.id)).toContain(head.id);
    expect(recovered.map((r) => r.id)).toContain(otherHead.id);
    expect(new Set(recovered.map((r) => r.subjectId)).size).toBe(200);
    await worker.enqueue(f.jobs.deliver, f.payload(head), { startAfter: 3600 });
    expect(await worker.enqueue(f.jobs.deliver, f.payload(head))).toBeNull();
    await f.jobs.retry.run({ workspaceId: f.ws }, f.ctx);
    await f.jobs.retry.run({ workspaceId: f.ws }, f.ctx);
    const queued = await t.superuser.query(
      `select data, priority, start_after <= now() as due from pgboss.job
      where name = 'sync.deliver' and singleton_key = $1 and state = 'created'`,
      [`recover:${head.id}`],
    );
    expect(queued.rows).toHaveLength(1);
    expect(queued.rows[0]).toMatchObject({ priority: 1, due: true });
    const result = await f.batch(
      recovered.slice(0, 20).map((r) => ({
        workspaceId: f.ws,
        sinkId: r.sinkId,
        deliveryId: r.id,
        subjectId: r.subjectId ?? undefined,
        recovery: true,
      })),
    );
    expect(result.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await f.warehouseCount()).toBe(20);
  });

  it('makes progress when an exclusive workspace fence outlasts the admission budget', async () => {
    const f = await fixture();
    const acquired = gate<number>(),
      release = gate();
    const fence = t.db.tenant(f.ws, async (tx) => {
      await lockWorkspace(tx, 'exclusive', 'keys.rebuild');
      acquired.release(
        Number(
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid,
        ),
      );
      await release.promise;
    });
    const pid = await acquired.promise;
    // Real lock wait, deterministic time: cross the admission deadline only
    // after PostgreSQL confirms a claim is blocked by the exclusive fence.
    let wall = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => wall);
    const work = f.batch(f.rows.slice(0, 20).map(f.payload), t.db, wall + 65_100);
    try {
      await expect
        .poll(
          async () =>
            (
              await t.superuser.query(
                'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
                [pid],
              )
            ).rows[0]?.blocked,
        )
        .toBe(true);
      expect(await f.warehouseCount()).toBe(0);
      wall += 101;
      release.release();
      expect((await work).every((r) => r.status === 'fulfilled')).toBe(true);
      // Previously every admitted claim checked the deadline AFTER the fence,
      // returned wait:1, and wrote nothing. Later gated rows may still defer.
      expect(await f.warehouseCount()).toBeGreaterThan(0);
      expect((await f.read()).some((r) => r.status === 'sent')).toBe(true);
    } finally {
      release.release();
      await Promise.allSettled([fence, work]);
      now.mockRestore();
    }
  });

  it('recovers claims after application connections are terminated mid-batch settlement', async () => {
    const f = await fixture();
    const execute = f.runtime.invoke;
    let settling = false;
    f.runtime.invoke = async (...args) => {
      if (!execute) throw new Error('Missing invoke');
      const result = await execute(...args);
      settling = true;
      return result;
    };
    let killed = 0;
    const interrupted: TenantDb = {
      ...t.db,
      tenant: (ws, run) =>
        t.db.tenant(ws, async (tx) => {
          if (settling) {
            const pid = Number(
              (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid,
            );
            // Keep a query in flight so failover rejects it, rather than
            // emitting an unhandled error on an idle checked-out pg client.
            const blocked = tx.execute(sql`select pg_sleep(10)`).then(
              () => undefined,
              (error: unknown) => error,
            );
            await expect
              .poll(
                async () =>
                  (
                    await t.superuser.query(
                      'select wait_event from pg_stat_activity where pid = $1',
                      [pid],
                    )
                  ).rows[0]?.wait_event,
              )
              .toBe('PgSleep');
            await t.superuser.query('select pg_terminate_backend($1)', [pid]);
            killed++;
            throw (await blocked) ?? new Error('The interrupted query unexpectedly completed');
          }
          return run(tx);
        }),
    };
    const selected = f.rows.slice(0, 20);
    const interruptedResults = await f.batch(selected.map(f.payload), interrupted);
    expect(killed).toBeGreaterThan(0);
    expect(interruptedResults.some((r) => r.status === 'rejected')).toBe(true);
    expect(await f.warehouseCount()).toBe(20);
    expect(
      (await f.read()).slice(0, 20).every((r) => r.status === 'pending' && r.attempts === 1),
    ).toBe(true);
    settling = false;
    f.advance(121_000);
    const recovered = await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, f.ctx.now()));
    for (const row of selected) expect(recovered.map((r) => r.id)).toContain(row.id);
    const retried = await f.batch(selected.map(f.payload));
    expect(retried.every((r) => r.status === 'fulfilled')).toBe(true);
    expect((await f.read()).slice(0, 20)).toEqual(
      selected.map(() => expect.objectContaining({ status: 'sent', attempts: 2 })),
    );
    // Retrying an ambiguous committed write remains an upsert, never a duplicate.
    expect(await f.warehouseCount()).toBe(20);
  });
});
