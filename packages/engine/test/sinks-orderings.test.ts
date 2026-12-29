/**
 * Orderings the formal model `models/Sink.tla` found (K1 to K3 there), run
 * against the real sweep, claim and settle.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type Connector, HELD_ERASURE_PREFIXES } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { deliveryStats } from '../src/delivery-stats.js';
import { deferSinkDelivery } from '../src/sinks/delivery.js';
import {
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  deliverSink,
  recoverSinkDeliveries,
  retrySinkDelivery,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';

const HOUR = 3_600_000;

describe.skipIf(databaseUrl() === null)('sink orderings', () => {
  let t: TestDatabase;
  const connectorFor = () =>
    createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `orderings:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** One company, one live HubSpot sink, a vendor that can be down, and a clock. */
  async function setup() {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const connection = await run((tx) =>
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
    const sink = await run((tx) =>
      createSink(tx, {
        name: 'Companies',
        mapping: 'hubspot-companies',
        connectionId: connection.id,
      }),
    );
    await run((tx) =>
      tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
    );
    await run((tx) => updateSink(tx, sink.id, { enabled: true }));
    const [company] = await run((tx) =>
      tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.io',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.io',
          memberCount: 14,
        })
        .returning({ id: schema.organisations.id }),
    );
    if (!company) throw new Error('missing company');
    const far: { members: unknown; writes: number } = { members: undefined, writes: 0 };
    const vendor = { up: true };
    let clock = Date.now() + 60_000;
    const runtime = {
      connectorFor,
      now: () => new Date(clock),
      invoke: async (_mapping: unknown, call: { propsValue?: Record<string, unknown> }) => {
        if (!vendor.up) return { ok: true, result: { status: 503, body: {} }, store: {} };
        const body = (call.propsValue?.body as { data?: { inputs?: { properties: object }[] } })
          ?.data;
        far.members = (body?.inputs?.[0]?.properties as Record<string, unknown>)?.ocmgr_members;
        far.writes++;
        return { ok: true, result: { status: 200, body: { results: [{ id: '1' }] } }, store: {} };
      },
    } as unknown as SinkRuntime;
    const rows = () =>
      run((tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.sinkId, sink.id))
          .orderBy(schema.sinkDeliveries.sequence),
      );
    return {
      ws,
      run,
      sink,
      far,
      vendor,
      rows,
      runtime,
      now: () => new Date(clock),
      pass: (ms: number) => {
        clock += ms;
      },
      record: (topic: string) =>
        run((tx) =>
          tx.insert(schema.outboundEvents).values({
            topic,
            payload: { specversion: 'v1', organisation_id: company.id, key: 'domain:acme.io' },
          }),
        ),
      sweep: () => run((tx) => sweepSinkEvents(tx)),
      deliver: (id: string) => deliverSink(t.db, ws, id, runtime),
      /** What the sweep, the retry job and the workers do until nothing is due. */
      async settle() {
        await this.sweep();
        for (let i = 0; i < 20; i++) {
          const due = await run((tx) => recoverSinkDeliveries(tx, 200, new Date(clock)));
          if (!due.length) return;
          for (const row of due) await this.deliver(row.id);
        }
        throw new Error('the sink did not settle');
      },
    };
  }

  it('K1: sends what being switched off skipped once the sink is on again', async () => {
    const s = await setup();
    await s.record('organisation.created');
    const [queued] = await s.sweep();
    if (!queued) throw new Error('missing delivery');
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: false }));
    expect((await s.deliver(queued.deliveryId)).status).toBe('noop');
    await s.settle();
    expect(s.far.writes, 'off means nothing is written').toBe(0);
    expect((await s.rows()).map((r) => r.status)).toEqual(['skipped']);

    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: true }));
    await s.settle();
    expect(s.far).toEqual({ members: 14, writes: 1 });
    expect((await s.rows()).map((r) => r.status)).toEqual(['sent']);

    // Saving a sink that is already on brings nothing back a second time.
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: true }));
    await s.settle();
    expect(s.far.writes).toBe(1);
  });

  it('K1: does not lose a row to a claim that began before the switch', async () => {
    const s = await setup();
    await s.record('organisation.created');
    const [queued] = await s.sweep();
    if (!queued) throw new Error('missing delivery');
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: false }));
    // The switch holds the sink's row; the claim has read the old state and waits for it.
    let claim: Promise<unknown> | undefined;
    await s.run(async (tx) => {
      await updateSink(tx, s.sink.id, { enabled: true });
      claim = s.deliver(queued.deliveryId);
      await vi.waitFor(async () => {
        const waiting = await t.superuser.query(
          `select 1 from pg_stat_activity where datname = current_database()
             and wait_event_type = 'Lock' and query like '%sinks%'`,
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      });
    });
    await claim;
    await s.settle();
    expect(s.far).toEqual({ members: 14, writes: 1 });
  });

  it('K1: leaves an archived sink’s rows final', async () => {
    const s = await setup();
    await s.record('organisation.created');
    const [queued] = await s.sweep();
    if (!queued) throw new Error('missing delivery');
    await s.run((tx) => deleteSink(tx, s.sink.id));
    await s.deliver(queued.deliveryId);
    await s.settle();
    expect((await s.rows()).map((r) => r.status)).toEqual(['skipped']);
    expect(s.far.writes).toBe(0);
  });

  /** A company that was sent, then dissolved while the vendor is down for hours. */
  async function outage() {
    const s = await setup();
    await s.record('organisation.created');
    await s.settle();
    expect(s.far.members).toBe(14);
    s.vendor.up = false;
    await s.record('organisation.dissolved');
    for (let i = 0; i < 9; i++) {
      await s.settle();
      s.pass(HOUR);
    }
    return s;
  }

  it('K2: keeps trying a cleanup for as long as the vendor is down', async () => {
    const s = await outage();
    const held = (await s.rows()).at(-1);
    expect(held).toMatchObject({ action: 'dissolve', status: 'pending' });
    s.vendor.up = true;
    await s.settle();
    expect(s.far.members).toBe(0);
    expect((await s.rows()).map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  it('K2: lets a person close a cleanup that has run out of ordinary attempts', async () => {
    const s = await outage();
    const id = (await s.rows()).at(-1)?.id as string;
    const closed = await s.run((tx) =>
      closeHeldSinkErasure(tx, id, {
        actor: { type: 'user', id: 'admin' },
        confirm: true,
        reason: 'account closed',
      }),
    );
    expect(closed.status).toBe('closed');
  });

  it('K2: a worker that dies in the last attempt does not end the cleanup', async () => {
    const s = await setup();
    await s.record('organisation.created');
    await s.settle();
    await s.record('organisation.dissolved');
    const [cleanup] = await s.sweep();
    if (!cleanup) throw new Error('missing cleanup');
    await s.run((tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 6, leasedUntil: sql`now() - interval '1 minute'` })
        .where(eq(schema.sinkDeliveries.id, cleanup.deliveryId)),
    );
    await s.settle();
    expect(s.far.members).toBe(0);
  });

  it('K3: a company that comes back during the outage ends as it is now', async () => {
    const s = await outage();
    await s.record('organisation.updated');
    await s.settle();
    s.vendor.up = true;
    s.pass(HOUR);
    await s.settle();
    s.pass(HOUR);
    await s.settle();
    expect((await s.rows()).map((r) => [r.action, r.status])).toEqual([
      ['upsert', 'sent'],
      ['dissolve', 'sent'],
      ['upsert', 'sent'],
    ]);
    expect(s.far.members).toBe(14);
  });

  it('K3: a cleanup that failed on an older version does not clear a company that came back', async () => {
    const s = await setup();
    await s.record('organisation.created');
    await s.settle();
    await s.record('organisation.dissolved');
    const [cleanup] = await s.sweep();
    if (!cleanup) throw new Error('missing cleanup');
    await s.run((tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'failed', attempts: 6, lastError: 'http 503' })
        .where(eq(schema.sinkDeliveries.id, cleanup.deliveryId)),
    );
    await s.record('organisation.updated');
    await s.settle();
    expect(s.far.members).toBe(14);
    await s.run((tx) =>
      retrySinkDelivery(tx, cleanup.deliveryId, { actor: { type: 'user', id: 'admin' } }),
    );
    await s.settle();
    expect(s.far.members).toBe(14);
    expect((await s.rows())[1]).toMatchObject({
      action: 'dissolve',
      status: 'skipped',
      lastError: expect.stringContaining('the company came back'),
    });
  });

  /** The first sink is archived with its cleanup still owed; another replaces it. */
  async function replaced() {
    const s = await outage();
    await s.run((tx) => deleteSink(tx, s.sink.id));
    const next = await s.run(async (tx) => {
      const [old] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, s.sink.id));
      if (!old) throw new Error('missing sink');
      const { id } = await createSink(tx, {
        name: 'Companies',
        mapping: 'hubspot-companies',
        connectionId: old.connectionId,
      });
      await tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, id));
      return updateSink(tx, id, { enabled: true });
    });
    s.vendor.up = true;
    const all = () =>
      s.run(async (tx) =>
        (await tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence)).map(
          (r) => [r.sinkId === next.id ? 'new' : 'old', r.action, r.status],
        ),
      );
    return { ...s, all };
  }

  it.each(['before', 'after'])(
    'K3: an archived sink’s cleanup, queued %s it, does not clear what its replacement sent',
    async (queued) => {
      const s = await replaced();
      await s.record('organisation.updated');
      const writes = await s.sweep();
      // Each sink reads events at its own speed, so either row can come first.
      if (queued === 'after')
        await s.run((tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set({ sequence: 1_000_000 })
            .where(eq(schema.sinkDeliveries.action, 'dissolve')),
        );
      for (const row of writes) await s.deliver(row.deliveryId);
      expect(s.far.members).toBe(14);
      s.pass(HOUR);
      await s.settle();
      expect(s.far.members).toBe(14);
      expect((await s.all()).sort()).toEqual([
        ['new', 'upsert', 'sent'],
        ['old', 'dissolve', 'skipped'],
        ['old', 'upsert', 'sent'],
      ]);
    },
  );

  it('K3: a replacement sink waits while the archived one is sending its cleanup', async () => {
    const s = await replaced();
    const cleanup = (await s.rows()).at(-1);
    if (!cleanup) throw new Error('missing cleanup');
    const lease = (until: Date | null) =>
      s.run((tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ leasedUntil: until })
          .where(eq(schema.sinkDeliveries.id, cleanup.id)),
      );
    await lease(new Date(s.now().getTime() + 60_000));
    await s.record('organisation.updated');
    const [write] = await s.sweep();
    if (!write) throw new Error('missing write');
    expect((await s.deliver(write.deliveryId)).status).toBe('retry_after');
    expect(s.far.members).toBe(14); // Not written again yet.
    expect(s.far.writes).toBe(1);
    await lease(null);
    expect((await s.deliver(write.deliveryId)).status).toBe('sent');
  });

  it('K1: does not send a change again that a later write already carried', async () => {
    const s = await setup();
    await s.record('organisation.created');
    const [first] = await s.sweep();
    if (!first) throw new Error('missing write');
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: false }));
    await s.deliver(first.deliveryId);
    // A write that went out while the sink was off, as a test send does.
    await s.run(async (tx) => {
      const [row] = await tx.select().from(schema.sinkDeliveries);
      if (!row) throw new Error('missing row');
      const { id: _id, sequence: _sequence, eventId: _eventId, ...rest } = row;
      await tx.insert(schema.sinkDeliveries).values({
        ...rest,
        eventId: randomUUID(),
        status: 'sent',
        lastError: null,
        sentAt: new Date(),
      });
    });
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: true }));
    expect((await s.rows()).map((r) => r.status)).toEqual(['skipped', 'sent']);
  });

  it('K2: holds a cleanup whose call may still run, and keeps its lease', async () => {
    const s = await setup();
    await s.record('organisation.created');
    await s.settle();
    await s.record('organisation.dissolved');
    const [cleanup] = await s.sweep();
    if (!cleanup) throw new Error('missing cleanup');
    const leasedUntil = new Date(s.now().getTime() + 120_000);
    const [row] = await s.run((tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 6, leasedUntil })
        .where(eq(schema.sinkDeliveries.id, cleanup.deliveryId))
        .returning(),
    );
    if (!row) throw new Error('missing row');
    await deferSinkDelivery(
      t.db,
      s.ws,
      { ...row, attempts: 5 },
      'http 503',
      s.now(),
      0,
      false,
      true,
    );
    expect((await s.rows()).at(-1)).toMatchObject({
      status: 'pending',
      leasedUntil,
      lastError: expect.stringContaining(HELD_ERASURE_PREFIXES.unanswered),
    });
  });

  it('K2: a cleanup that the vendor does not complete asks for attention until it does', async () => {
    const s = await setup();
    const signals = () =>
      s.run(async (tx) =>
        (
          await tx.execute<{ reason: string; state: string }>(
            sql`select reason, state from attention_signals where source = 'sink'`,
          )
        ).rows.map((r) => [r.reason, r.state]),
      );
    await s.record('organisation.created');
    await s.settle();
    await s.record('organisation.dissolved');
    const [cleanup] = await s.sweep();
    if (!cleanup) throw new Error('missing cleanup');
    const set = (values: Partial<typeof schema.sinkDeliveries.$inferInsert>) =>
      s.run(async (tx) => {
        await tx.execute(sql`select set_config('app.workflows', 'on', true)`);
        await tx
          .update(schema.sinkDeliveries)
          .set(values)
          .where(eq(schema.sinkDeliveries.id, cleanup.deliveryId));
      });
    await set({ lastError: 'http 503' });
    expect(await signals()).toEqual([]);
    for (const prefix of Object.values(HELD_ERASURE_PREFIXES)) {
      await set({ lastError: `${prefix}; retried hourly. http 503` });
      expect(await signals()).toEqual([['failed', 'open']]);
      const stats = await s.run((tx) => deliveryStats(tx, 'sink', [s.sink.id]));
      expect(stats.get(s.sink.id)?.counts.held).toBe(1);
      await set({ status: 'sent', lastError: null });
      expect(await signals()).toEqual([['failed', 'recovered']]);
      await set({ status: 'pending' });
    }
  });

  it.each([
    ['full write', false, 'skipped'],
    ['partial refresh', true, 'pending'],
  ])('K1: a later %s leaves the skipped full write %s', async (_l, activityRefresh, expected) => {
    const s = await setup();
    await s.record('organisation.created');
    const [first] = await s.sweep();
    if (!first) throw new Error('missing write');
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: false }));
    await s.deliver(first.deliveryId);
    await s.run(async (tx) => {
      const [row] = await tx.select().from(schema.sinkDeliveries);
      if (!row) throw new Error('missing row');
      const { id: _id, sequence: _sequence, eventId: _eventId, ...rest } = row;
      await tx.insert(schema.sinkDeliveries).values({
        ...rest,
        eventId: randomUUID(),
        status: 'sent',
        lastError: null,
        sentAt: new Date(),
        activityRefresh,
      });
    });
    await s.run((tx) => updateSink(tx, s.sink.id, { enabled: true }));
    expect((await s.rows()).map((r) => r.status)).toEqual([expected, 'sent']);
  });

  it('K3: two sinks that wrote a company only before it dissolved do clear it', async () => {
    const s = await setup();
    const next = await s.run(async (tx) => {
      const [old] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, s.sink.id));
      if (!old) throw new Error('missing sink');
      const { id } = await createSink(tx, {
        name: 'Two',
        mapping: 'hubspot-companies',
        connectionId: old.connectionId,
      });
      await tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, id));
      return updateSink(tx, id, { enabled: true });
    });
    await s.record('organisation.created');
    await s.settle();
    expect(s.far).toEqual({ members: 14, writes: 2 });
    for (const id of [s.sink.id, next.id])
      await s.run((tx) => updateSink(tx, id, { enabled: false }));
    // The company is back before either cleanup runs, but nothing wrote it since.
    // This clock runs ahead of the database's, so date the two writes back.
    await s.run((tx) =>
      tx.update(schema.sinkDeliveries).set({ sentAt: new Date(Date.now() - HOUR) }),
    );
    await s.record('organisation.dissolved');
    await s.settle();
    const rows = await s.run((tx) => tx.select().from(schema.sinkDeliveries));
    expect(rows.filter((r) => r.action === 'dissolve').map((r) => r.status)).toEqual([
      'sent',
      'sent',
    ]);
  });
});
