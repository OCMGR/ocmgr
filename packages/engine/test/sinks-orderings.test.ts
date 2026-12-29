/**
 * Orderings the formal model `models/Sink.tla` found (K1 to K3 there), run
 * against the real sweep, claim and settle.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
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
import {
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  deliverSink,
  recoverSinkDeliveries,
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
});
