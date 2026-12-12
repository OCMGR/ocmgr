import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { updateConnection } from '../src/connections.js';
import { STOPPED_DELIVERY } from '../src/constants.js';
import { recordInbound, replayInbound } from '../src/inbound.js';

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function pausedPool(pool: pg.Pool, pause: (text: string, pid: number) => Promise<void>): pg.Pool {
  const bind = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function')
          return async (...args: unknown[]) => {
            const config = args[0] as string | { text?: string };
            await pause(
              typeof config === 'string' ? config : (config?.text ?? ''),
              (t as unknown as { processID: number }).processID,
            );
            return value.apply(t, args);
          };
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  return bind(pool);
}
describe.skipIf(databaseUrl() === null)('inbound replay and connection resume', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `review:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('replay and resume must not deadlock on inbound and connection locks', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, connectionId));
      const receipt = await recordInbound(tx, {
        connectionId,
        providerEventId: 'held-event',
        raw: Buffer.from('{}'),
        verified: true,
      });
      await tx
        .update(schema.inboundEvents)
        .set({ error: STOPPED_DELIVERY })
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id));
      return { connectionId, id: receipt.inbound_event_id };
    });
    const entered = gate<number>();
    const release = gate();
    let paused = false;
    const replayDb = createDb(
      pausedPool(t.pool, async (text, pid) => {
        if (paused || !text.startsWith('insert into "inbound_events"')) return;
        paused = true;
        entered.release(pid);
        await release.promise;
      }),
    );
    const replay = replayDb.tenant(ws, (tx) => replayInbound(tx, seeded.id));
    const replayPid = await entered.promise;
    const activation = t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: seeded.connectionId,
        config: {},
        status: 'active',
        connectorFor: () =>
          ({
            name: 'github',
            source: 'github',
            configSchema: z.object({}),
            setup: { inputs: [] },
          }) as unknown as Connector,
      }),
    );
    const settled = Promise.allSettled([replay, activation]);
    try {
      await expect
        .poll(
          async () =>
            (
              await t.superuser.query<{ blocked: boolean }>(
                'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
                [replayPid],
              )
            ).rows[0]?.blocked,
          { timeout: 10000 },
        )
        .toBe(true);
    } finally {
      release.release();
    }
    const results = await settled;
    const errors = results.flatMap((r) =>
      r.status === 'rejected' ? [`${String(r.reason)} CAUSE ${String(r.reason?.cause)}`] : [],
    );
    expect(errors).toEqual([]);
  });
});
