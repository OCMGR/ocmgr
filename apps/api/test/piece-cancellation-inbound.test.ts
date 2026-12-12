/**
 * The inbound half of cancelling a piece call, through the real prepare: a
 * delivery cut off by a deploy stays received and comes back, and a native
 * connector never sees the job's signal.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  inboundJobs,
  pendingInbound,
  recordInbound,
  setCredentials,
} from '@ocmgr/engine';
import { createPieceConnector, pieceCapacity, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const seams = vi.hoisted(() => ({
  connector: undefined as unknown,
}));
vi.mock('@ocmgr/connectors', async (original) => {
  const real = await original<typeof import('@ocmgr/connectors')>();
  return {
    ...real,
    connectorForConnection: (row: { kind: string; config: Record<string, unknown> }) =>
      seams.connector ?? real.connectorForConnection(row),
  };
});

const hubspot = pieceMapping('hubspot');
const body = [{ objectId: 7, portalId: 1, subscriptionType: 'contact.creation', eventId: 1 }];

describe.skipIf(databaseUrl() === null)('cancelling a piece webhook delivery', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const received = async () =>
    h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot', enabled: true },
          credentials: { access_token: 'token', secret: 'x'.repeat(40) },
        },
        createPieceConnector(hubspot) as unknown as Connector,
      );
      const receipt = await recordInbound(tx, {
        connectionId: connection.id,
        raw: Buffer.from(JSON.stringify(body)),
        verified: true,
      });
      return { connection: connection.id, id: receipt.inbound_event_id };
    });
  const job = () =>
    inboundJobs({
      name: 'piece.inbound',
      prepare: nativeInboundPrepare(h.t.db),
      dispatch: async () => {},
    }).process;
  const context = (signal: AbortSignal) =>
    ({
      db: h.t.db,
      now: () => new Date(),
      jobId: randomUUID(),
      signal,
      log: () => {},
      enqueue: async () => randomUUID(),
    }) as never;
  const expectStillOwed = async (connection: string, id: string) => {
    const state = await h.t.db.tenant(h.workspaceId, async (tx) => ({
      row: (await tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)))[0],
      connection: (
        await tx.select().from(schema.connections).where(eq(schema.connections.id, connection))
      )[0],
    }));
    expect(state.row?.status).toBe('received');
    expect(state.row?.processedAt).toBeNull();
    expect(state.row?.error).toMatch(/worker stopped|ran out of time/);
    expect(state.row?.error).not.toMatch(/busy|credential|verify/i);
    expect(state.connection?.status).toBe('active');
    // The minute sweep brings it back with no queue job left to rely on.
    const due = new Date((state.row?.nextAttemptAt?.getTime() ?? 0) + 1000);
    expect(await h.t.db.sweeper((tx) => pendingInbound(tx, 1000, due))).toContainEqual({
      workspaceId: h.workspaceId,
      id,
    });
  };

  it('stays received when its running child is killed', async () => {
    const controller = new AbortController();
    let called = 0;
    seams.connector = createPieceConnector(hubspot, {
      invoke: (async (_m: unknown, _i: unknown, _t: unknown, signal?: AbortSignal) => {
        called++;
        if (!signal) return { ok: false, error: 'failed' };
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ ok: false, error: 'cancelled' }), {
            once: true,
          });
          controller.abort();
        });
      }) as never,
    });
    const { connection, id } = await received();
    await job().run({ workspaceId: h.workspaceId, id } as never, context(controller.signal));
    expect(called).toBe(1);
    await expectStillOwed(connection, id);
  });

  it('stays received when it is removed from the queue', async () => {
    seams.connector = createPieceConnector(hubspot);
    const { connection, id } = await received();
    const release = await pieceCapacity.acquire();
    const waiting = pieceCapacity as unknown as { waiting: unknown[] };
    const controller = new AbortController();
    try {
      const run = job().run(
        { workspaceId: h.workspaceId, id } as never,
        context(controller.signal),
      );
      await vi.waitFor(() => expect(waiting.waiting.length).toBeGreaterThan(0), { timeout: 5000 });
      controller.abort();
      await Promise.race([
        run,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('the waiter kept its place')), 2000),
        ),
      ]);
    } finally {
      release?.();
    }
    await expectStillOwed(connection, id);
  });

  it('stays received when a stop comes before its token refresh', async () => {
    seams.connector = createPieceConnector(hubspot);
    const { connection, id } = await received();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, connection, {
        clientId: 'client',
        clientSecret: 'secret',
        access_token: 'old',
        refresh_token: 'refresh',
        expires_at: '2020-01-01T00:00:00Z',
        secret: 'x'.repeat(40),
      }),
    );
    await job().run({ workspaceId: h.workspaceId, id } as never, context(AbortSignal.abort()));
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
    );
    expect(row?.status).toBe('received');
    expect(row?.processedAt).toBeNull();
    expect(row?.nextAttemptAt?.getTime()).toBeGreaterThan(Date.now());
    expect(row?.error).not.toMatch(/failed|credential|verify/i);
  });

  it('never hands the signal to a native connector', async () => {
    const seen: unknown[] = [];
    seams.connector = {
      ...createPieceConnector(hubspot),
      name: 'gradual',
      verifyWebhook: () => {},
      handleWebhook: async (ctx: { signal?: AbortSignal }) => {
        seen.push(ctx.signal);
        return { fragments: [], activities: [] };
      },
    };
    const { id } = await received();
    await job().run(
      { workspaceId: h.workspaceId, id } as never,
      context(new AbortController().signal),
    );
    expect(seen).toEqual([undefined]);
  });
});
