import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createSink, deliverSink, type SinkRuntime } from '../src/sinks.js';

describe.skipIf(databaseUrl() === null)('active sink delivery leases', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `lease:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each(['final attempt', 'broken configuration'] as const)(
    'leaves the active lease intact when a duplicate sees %s',
    async (scenario) => {
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(pieceMapping('snowflake'), {}) as unknown as Connector;
      const config = { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH' };
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'piece:snowflake', config }, connector),
      );
      const sink = await t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'Lease check', mapping: 'snowflake', connectionId: connection.id }),
      );
      const delivery = await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id));
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('Missing test member');
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: member.id,
            action: scenario === 'final attempt' ? 'upsert' : 'redact',
            attempts: scenario === 'final attempt' ? 5 : 0,
          })
          .returning();
        if (!row) throw new Error('Missing test delivery');
        return row;
      });
      let entered = () => {};
      let release = () => {};
      const called = new Promise<void>((done) => {
        entered = done;
      });
      const held = new Promise<void>((done) => {
        release = done;
      });
      const invoke = vi.fn(async () => {
        entered();
        await held;
        return { ok: true as const, result: { status: 200, body: {} }, store: {} };
      });
      const now = new Date();
      const runtime: SinkRuntime = { connectorFor: () => connector, invoke, now: () => now };
      const active = deliverSink(t.db, ws, delivery.id, runtime);
      const read = () =>
        t.db.tenant(
          ws,
          async (tx) =>
            (
              await tx
                .select()
                .from(schema.sinkDeliveries)
                .where(eq(schema.sinkDeliveries.id, delivery.id))
            )[0],
        );
      let followingId: string | undefined;
      try {
        await Promise.race([
          called,
          active.then(() => {
            throw new Error('Delivery did not reach the vendor');
          }),
        ]);
        const claimed = await read();
        expect(claimed?.leasedUntil?.getTime()).toBeGreaterThan(now.getTime());
        if (scenario === 'broken configuration') {
          await t.db.tenant(ws, (tx) =>
            tx
              .update(schema.connections)
              .set({
                config: {
                  connector: 'piece:snowflake',
                  account: config.account,
                  warehouse: config.warehouse,
                },
              })
              .where(eq(schema.connections.id, connection.id)),
          );
        }
        expect(await deliverSink(t.db, ws, delivery.id, runtime)).toEqual({
          status: 'noop',
          reason: 'another worker has claimed it',
        });
        expect(await read()).toEqual(claimed);
        const [following] = await t.db.tenant(ws, (tx) =>
          tx
            .insert(schema.sinkDeliveries)
            .values({
              sinkId: sink.id,
              eventId: randomUUID(),
              memberId: delivery.memberId,
              action: 'redact',
            })
            .returning(),
        );
        if (!following) throw new Error('Missing following erasure');
        followingId = following.id;
        expect(await deliverSink(t.db, ws, following.id, runtime)).toMatchObject({
          status: 'retry_after',
        });
        expect(invoke).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await active;
      }
      expect(await active).toMatchObject({ status: 'sent' });
      if (scenario === 'final attempt' && followingId) {
        expect(await deliverSink(t.db, ws, followingId, runtime)).toMatchObject({ status: 'sent' });
        expect(invoke).toHaveBeenCalledTimes(2);
      }
    },
  );
});
