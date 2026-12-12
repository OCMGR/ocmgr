import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { createPieceConnector, createWarehouseBatcher, pieceMapping } from '@ocmgr/pieces-host';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, setCredentials } from '../src/connections.js';
import { redactMember } from '../src/redact.js';
import { claimSinkAttempt } from '../src/sinks/delivery.js';
import {
  createSink,
  deliverSink,
  enqueueSinkDeliveries,
  recoverSinkDeliveries,
  type SinkRuntime,
  sweepSinkEvents,
} from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function reached<T>(point: Promise<T>, operation: Promise<unknown>): Promise<T> {
  return Promise.race([
    point,
    operation.then(() => {
      throw new Error('Delivery finished before the expected barrier');
    }),
  ]);
}

/** Pause after the real audit SELECT returns, before its answer reaches the writer. */
function afterAuditRead(tx: TenantTx, pause: () => Promise<void>): TenantTx {
  const watch = (query: object): object =>
    new Proxy(query, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        if (key === 'then')
          return (fulfilled: (value: unknown) => unknown, rejected: (error: unknown) => unknown) =>
            Promise.resolve(target)
              .then(async (result) => {
                const toSQL = Reflect.get(target, 'toSQL');
                if (
                  typeof toSQL === 'function' &&
                  String((Reflect.apply(toSQL, target, []) as { sql: string }).sql).includes(
                    '"audit_events"',
                  )
                )
                  await pause();
                return result;
              })
              .then(fulfilled, rejected);
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args);
          return next !== null && typeof next === 'object' ? watch(next) : next;
        };
      },
    });
  return new Proxy(tx, {
    get(target, key, receiver) {
      if (key === 'select')
        return (...args: unknown[]) => watch(Reflect.apply(target.select, target, args));
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Real tenant claims/completion; only the remote SQL API is replaced.
describe.skipIf(databaseUrl() === null)('live warehouse batch claims', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `live:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture(mapping = 'snowflake', count = 2) {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(pieceMapping(mapping), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: `piece:${mapping}`,
          config:
            mapping === 'postgres'
              ? { host: 'warehouse.example', database: 'DB' }
              : { account: 'myorg-account1', database: 'DB', warehouse: 'WH', role: 'OCMGR' },
          credentials:
            mapping === 'postgres'
              ? { user: 'test', password: 'test' }
              : { programmaticAccessToken: 'test-pat' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'live',
        mapping,
        connectionId: connection.id,
      }),
    );
    const rows = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      const members = await tx
        .insert(schema.members)
        .values(Array.from({ length: count }, () => ({})))
        .returning();
      return tx
        .insert(schema.sinkDeliveries)
        .values(
          members.map((member) => ({
            sinkId: sink.id,
            memberId: member.id,
            eventId: randomUUID(),
            action: 'upsert' as const,
          })),
        )
        .returning();
    });
    const calls: string[] = [];
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      snowflakeFetch: async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)).statement);
        return Response.json({ code: '090001' });
      },
    };
    const read = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(
            inArray(
              schema.sinkDeliveries.id,
              rows.map((r) => r.id),
            ),
          )
          .orderBy(schema.sinkDeliveries.sequence),
      );
    return { ws, sink, rows, runtime, calls, read };
  }
  async function batch(f: Awaited<ReturnType<typeof fixture>>, db: TenantDb = t.db) {
    const job = sinkJobs(f.runtime).deliver;
    const payloads = f.rows.map((r) => ({
      workspaceId: f.ws,
      sinkId: f.sink.id,
      deliveryId: r.id,
      subjectId: r.memberId ?? undefined,
    }));
    const run = job.prepareBatch?.(payloads, Date.now() + 180_000);
    if (!run) throw new Error('Missing system batch hook');
    const ctx = {
      db,
      now: () => new Date(),
      log: f.runtime.log ?? (() => {}),
      enqueue: async () => null,
    } as unknown as JobContext;
    return Promise.allSettled(payloads.map((p) => run(p, ctx)));
  }
  it('claims and settles a warehouse batch alongside a shared ingest fence', async () => {
    const f = await fixture();
    const held = gate(),
      release = gate();
    const ingest = t.db.tenant(f.ws, async (tx) => {
      await lockWorkspace(tx, 'shared', 'inbound.commit');
      held.release();
      await release.promise;
    });
    await held.promise;
    const work = batch(f);
    try {
      await vi.waitFor(
        async () => expect((await f.read()).every((r) => r.status === 'sent')).toBe(true),
        { timeout: 10_000 },
      );
      expect(f.calls).toHaveLength(1);
    } finally {
      release.release();
      await Promise.all([ingest, work]);
    }
  });
  it('uses the new credentials for claims after a rotation during one fetch', async () => {
    const f = await fixture();
    const contextCache = new Map();
    const seen: string[] = [];
    const runtime: SinkRuntime = {
      ...f.runtime,
      warehouseDispatch: async (ctx) => {
        seen.push(String(ctx.credentials.programmaticAccessToken));
        return { status: 'ok', response: {} };
      },
    };
    const [first, second] = f.rows;
    if (!first || !second) throw new Error('Missing delivery fixtures');
    await deliverSink(t.db, f.ws, first.id, runtime, { contextCache });
    await t.db.tenant(f.ws, async (tx) => {
      await setCredentials(tx, f.sink.connectionId, { programmaticAccessToken: 'replacement-pat' });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, f.sink.id));
    });
    await deliverSink(t.db, f.ws, second.id, runtime, { contextCache });
    expect(seen).toEqual(['test-pat', 'replacement-pat']);
  });
  it('sees an erasure committed while the batch is still claiming its other rows', async () => {
    const f = await fixture();
    const [first, second] = f.rows;
    if (!first || !second?.memberId) throw new Error('Missing rows');
    const dispatch = createWarehouseBatcher(f.rows.map((r) => r.id));
    const prepared = gate();
    const sending = deliverSink(
      t.db,
      f.ws,
      first.id,
      { ...f.runtime, warehouseDispatch: dispatch },
      {
        onProperties: () => prepared.release(),
      },
    );
    try {
      await reached(prepared.promise, sending);
      await redactMember(t.db, f.ws, { memberId: second.memberId, reason: 'During batch claim' });
      expect(
        await deliverSink(t.db, f.ws, second.id, { ...f.runtime, warehouseDispatch: dispatch }),
      ).toEqual({ status: 'noop', reason: 'member no longer eligible' });
    } finally {
      dispatch.settled?.(second.id);
      await sending;
    }
    expect(f.calls).toHaveLength(1);
    expect(await f.read()).toMatchObject([
      { status: 'sent', attempts: 1 },
      {
        status: 'skipped',
        attempts: 0,
        leasedUntil: null,
        sentFields: {},
        lastError: 'the member was merged or erased before delivery',
      },
    ]);
    expect(f.calls[0]).not.toContain(second.memberId);
    expect(f.calls[0]).not.toContain('UNION ALL');
  });
  it.each(['redaction', 'sweep'] as const)(
    'excludes %s between a batch settle audit read and its receipt write',
    async (phase) => {
      const f = await fixture();
      const first = f.rows[0];
      if (!first?.memberId) throw new Error('Missing member');
      const read = gate<number>(),
        release = gate();
      let finalizing = false,
        paused = false,
        redactionCommitted = false,
        erased = false;
      const erase = async () => {
        for (const row of f.rows)
          if (row.memberId)
            await redactMember(t.db, f.ws, { memberId: row.memberId, reason: 'Batch settle race' });
        redactionCommitted = true;
      };
      f.runtime.snowflakeFetch = async () => {
        // In the sweep case, commit erasure before settlement starts. Only the
        // delivery row lock can then exclude the later, non-graph-fenced sweep.
        if (phase === 'sweep') await erase();
        finalizing = true;
        return Response.json({ code: '090001' });
      };
      const observed: TenantDb = {
        ...t.db,
        tenant: (ws, run) =>
          t.db.tenant(ws, async (tx) => {
            if (!finalizing) return run(tx);
            return run(
              afterAuditRead(tx, async () => {
                if (paused) return;
                paused = true;
                const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
                read.release(Number(pid.rows[0]?.pid));
                await release.promise;
              }),
            );
          }),
      };
      const sending = batch(f, observed);
      let erasing: Promise<unknown> | undefined;
      try {
        const pid = await reached(read.promise, sending);
        erasing = (async () => {
          if (phase === 'redaction') await erase();
          await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
          erased = true;
        })();
        await expect
          .poll(
            async () =>
              erased ||
              (
                await t.superuser.query<{ blocked: boolean }>(
                  'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
                  [pid],
                )
              ).rows[0]?.blocked,
          )
          .toBe(true);
        expect(erased).toBe(false);
        expect(redactionCommitted).toBe(phase === 'sweep');
      } finally {
        release.release();
        await Promise.all([sending, ...(erasing ? [erasing] : [])]);
      }
      expect((await sending).every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await f.read()).toMatchObject(
        f.rows.map(() => ({
          status: 'sent',
          attempts: 1,
          leasedUntil: null,
          sentFields: {},
        })),
      );
      const cleanups = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, f.sink.id)),
      );
      expect(
        cleanups
          .filter((r) => r.action === 'redact')
          .map((r) => r.memberId)
          .sort(),
      ).toEqual(f.rows.map((r) => r.memberId).sort());
    },
  );
  it('one fetched batch makes one statement, with a claim and receipt per row', async () => {
    const f = await fixture();
    await batch(f);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toContain('UNION ALL');
    expect(await f.read()).toMatchObject([
      { status: 'sent', attempts: 1, leasedUntil: null },
      { status: 'sent', attempts: 1, leasedUntil: null },
    ]);
  });
  it('holds at most four connections while forty rows claim, share a statement and settle', async () => {
    const f = await fixture('snowflake', 40);
    let active = 0;
    let peak = 0;
    const counting: TenantDb = {
      ...t.db,
      tenant: async (ws, fn) => {
        peak = Math.max(peak, ++active);
        try {
          return await t.db.tenant(ws, fn);
        } finally {
          active--;
        }
      },
    };
    const settled = await batch(f, counting);
    expect(settled.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
    expect(f.calls).toHaveLength(1);
    const rows = await f.read();
    expect(rows).toHaveLength(40);
    expect(rows.every((r) => r.status === 'sent' && r.attempts === 1)).toBe(true);
  });
  it('one bad row rolls back, then falls back individually without a second attempt', async () => {
    const f = await fixture();
    let n = 0;
    f.runtime.snowflakeFetch = async () =>
      ++n === 2
        ? Response.json({ code: '090001' })
        : Response.json({ code: '100038', sqlState: '22018' }, { status: 422 });
    await batch(f);
    expect(n).toBe(3);
    const completed = await f.read();
    expect(completed.map((r) => r.status).sort()).toEqual(['sent', 'skipped']);
    expect(completed.map((r) => r.attempts)).toEqual([1, 1]);
  });
  it('an ambiguous end retries each row and retains its independent Snowflake lease', async () => {
    const f = await fixture();
    let calls = 0;
    f.runtime.snowflakeFetch = async () => {
      calls++;
      throw new Error('Lost reply');
    };
    expect((await batch(f)).every((r) => r.status === 'fulfilled')).toBe(true);
    expect(calls).toBe(1);
    for (const row of await f.read()) {
      expect(row).toMatchObject({ status: 'pending', attempts: 1 });
      expect(row.leasedUntil).not.toBeNull();
    }
  });
  it('defers a fetched batch past admission without claiming or spending attempts', async () => {
    const f = await fixture();
    const outcomes = await Promise.all(
      f.rows.map((row) =>
        deliverSink(t.db, f.ws, row.id, f.runtime, { admissionDeadline: Date.now() - 1 }),
      ),
    );
    expect(outcomes.every((outcome) => outcome.status === 'retry_after')).toBe(true);
    expect((await f.read()).every((row) => row.attempts === 0 && row.leasedUntil === null)).toBe(
      true,
    );
    expect(f.calls).toEqual([]);
  });
  it('settles cap deferrals without claiming a participant or hanging its batch', async () => {
    const f = await fixture();
    f.runtime.billingMode = 'polar';
    await t.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [f.ws],
    );
    await batch(f);
    expect((await f.read()).every((row) => row.attempts === 0)).toBe(true);
    expect(f.calls).toEqual([]);
  });
  it('does not let a duplicate worker or erasure pass an upsert waiting to dispatch', async () => {
    const f = await fixture();
    const first = f.rows[0];
    if (!first?.memberId) throw new Error('Missing member');
    const dispatch = createWarehouseBatcher([...f.rows.map((r) => r.id), 'gate']);
    let ready = 0;
    let release: () => void = () => {};
    const prepared = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = f.rows.map((r) =>
      deliverSink(
        t.db,
        f.ws,
        r.id,
        { ...f.runtime, warehouseDispatch: dispatch },
        {
          onProperties: () => {
            if (++ready === f.rows.length) release();
          },
        },
      ),
    );
    await prepared;
    expect((await deliverSink(t.db, f.ws, first.id, f.runtime)).status).toBe('noop');
    await redactMember(t.db, f.ws, { memberId: first.memberId, reason: 'Before batch send' });
    const erased = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: first.memberId },
      }),
    );
    const erasure = erased[0];
    if (!erasure) throw new Error('Claimed copy must receive erasure');
    expect((await deliverSink(t.db, f.ws, erasure.deliveryId, f.runtime)).status).toBe(
      'retry_after',
    );
    expect(f.calls).toHaveLength(0);
    dispatch.settled?.('gate');
    await Promise.all(work);
    expect((await f.read())[0]?.sentFields).toEqual({});
    // Existing persisted retry is respected; advancing time lets cleanup follow.
    await deliverSink(t.db, f.ws, erasure.deliveryId, {
      ...f.runtime,
      now: () => new Date(Date.now() + 180_000),
    });
    expect(f.calls).toHaveLength(2);
  });
  it('reclaims each expired claim after a crashed batch, spending only the next attempt', async () => {
    const f = await fixture();
    const past = new Date(Date.now() - 180_000);
    for (const row of f.rows)
      await t.db.tenant(f.ws, (tx) => claimSinkAttempt(tx, row.id, 0, past));
    await batch(f);
    expect(f.calls).toHaveLength(2);
    expect(f.calls.every((statement) => !statement.includes('UNION ALL'))).toBe(true);
    expect(await f.read()).toMatchObject([
      { status: 'sent', attempts: 2 },
      { status: 'sent', attempts: 2 },
    ]);
  });
  it('keeps a failed settlement class through expired final-attempt recovery', async () => {
    const f = await fixture('postgres', 1);
    const row = f.rows[0];
    if (!row) throw new Error('Missing row');
    const log = vi.fn();
    let finalizing = false,
      failed = false;
    f.runtime.log = log;
    f.runtime.invoke = async () => {
      finalizing = true;
      return { ok: true, result: {}, store: {} };
    };
    const observed: TenantDb = {
      ...t.db,
      tenant: (ws, run) =>
        t.db.tenant(ws, async (tx) => {
          if (finalizing && !failed) {
            failed = true;
            throw Object.assign(new Error('private SQL'), { code: '40001' });
          }
          return run(tx);
        }),
    };
    await expect(deliverSink(observed, f.ws, row.id, f.runtime)).rejects.toThrow('private SQL');
    expect((await f.read())[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'Sink settlement failed (sqlstate:40001)',
    });
    expect((await f.read())[0]?.leasedUntil).not.toBeNull();
    expect(log).toHaveBeenCalledWith(
      'sink: settlement failed',
      expect.objectContaining({ failure_class: 'sqlstate:40001' }),
    );
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 6, leasedUntil: new Date(0) })
        .where(eq(schema.sinkDeliveries.id, row.id));
      await recoverSinkDeliveries(tx, 200, new Date());
    });
    expect((await f.read())[0]).toMatchObject({
      status: 'failed',
      attempts: 6,
      lastError: 'gave up after six attempts: Sink settlement failed (sqlstate:40001)',
    });
  });
  it('persists and logs SQLSTATE without driver text on batch failure', async () => {
    const f = await fixture('postgres');
    const log = vi.fn();
    f.runtime.log = log;
    f.runtime.invoke = async () => {
      throw new Error('private SQL and values', {
        cause: Object.assign(new Error('private provider text'), { code: '40P01' }),
      });
    };
    await batch(f);
    expect(
      (await f.read()).every((r) => r.lastError === 'Warehouse batch failed (sqlstate:40P01)'),
    ).toBe(true);
    expect(log).toHaveBeenCalledWith(
      'sink: invocation outcome',
      expect.objectContaining({ failure_class: 'sqlstate:40P01' }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
  it.each([
    { failureClass: 'sqlstate:23514', path: 'sink: invocation failed', thrown: true },
    { failureClass: 'http:503', path: 'sink: invocation outcome', thrown: false },
  ])(
    'retains terminal $failureClass without provider text',
    async ({ failureClass, path, thrown }) => {
      const f = await fixture('postgres', 1);
      const row = f.rows[0];
      if (!row) throw new Error('Missing row');
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ attempts: 5 })
          .where(eq(schema.sinkDeliveries.id, row.id)),
      );
      const log = vi.fn();
      f.runtime.log = log;
      f.runtime.invoke = async () => {
        if (thrown)
          throw Object.assign(new Error('private SQL and provider values'), { code: '23514' });
        return { ok: false, error: 'http', httpStatus: 503 };
      };
      const [result] = await batch(f);
      expect(result).toMatchObject({ status: 'rejected', reason: { failureClass } });
      expect((await f.read())[0]).toMatchObject({
        status: 'failed',
        attempts: 6,
        lastError: expect.stringContaining(`(${failureClass})`),
      });
      for (const message of [path, 'sink: delivery handler failed'])
        expect(log).toHaveBeenCalledWith(message, {
          delivery_id: row.id,
          failure_class: failureClass,
        });
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    },
  );
  it('isolates an unstructured Postgres failure after one attempt: nine sent, only the bad row fails', async () => {
    const f = await fixture('postgres', 10);
    const bad = f.rows[0]?.memberId;
    if (!bad) throw new Error('Missing bad member');
    let clock = new Date();
    f.runtime.now = () => clock;
    const calls: unknown[][] = [];
    const log = vi.fn();
    f.runtime.log = log;
    f.runtime.invoke = async (_mapping, invocation) => {
      const args = invocation.propsValue.args as unknown[];
      calls.push(args);
      return args.includes(bad)
        ? { ok: false, error: 'failed' }
        : { ok: true, result: { status: 200 }, store: {} };
    };
    await batch(f);
    expect(calls).toHaveLength(1);
    expect(
      (await f.read()).every((r) => r.lastError === 'Warehouse batch failed (piece:failed)'),
    ).toBe(true);
    expect(log).toHaveBeenCalledWith(
      'sink: invocation outcome',
      expect.objectContaining({ failure_class: 'piece:failed' }),
    );
    expect((await f.read()).every((r) => r.status === 'pending' && r.attempts === 1)).toBe(true);
    for (let attempt = 2; attempt <= 6; attempt++) {
      const pending = (await f.read()).filter((r) => r.status === 'pending');
      clock = new Date(Math.max(...pending.map((r) => r.nextAttemptAt?.getTime() ?? 0)) + 1);
      const before = calls.length;
      await batch(f);
      expect(calls.length - before).toBe(attempt === 2 ? 10 : 1);
    }
    const rows = await f.read();
    expect(rows.filter((r) => r.status === 'sent')).toHaveLength(9);
    expect(rows.filter((r) => r.memberId !== bad).every((r) => r.attempts === 2)).toBe(true);
    expect(rows.find((r) => r.memberId === bad)).toMatchObject({
      status: 'failed',
      attempts: 6,
      lastError: 'the piece invocation failed (piece:failed)',
    });
    expect(calls.slice(1).every((args) => args.length * 10 === calls[0]?.length)).toBe(true);
    const failures = log.mock.calls.filter(([, fields]) => fields?.failure_class !== undefined);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every(([, fields]) => fields?.failure_class === 'piece:failed')).toBe(true);
    expect(
      log.mock.calls.filter(([message]) => message === 'sink: delivery handler failed'),
    ).toEqual([
      [
        'sink: delivery handler failed',
        {
          delivery_id: rows.find((r) => r.memberId === bad)?.id,
          failure_class: 'piece:failed',
        },
      ],
    ]);
  });
});
