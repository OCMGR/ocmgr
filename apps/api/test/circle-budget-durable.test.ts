/**
 * Circle bills per call, and an attendance burst spends two per delivery.
 * Those calls must be durable before reconciliation, or a restart loses them.
 * Every "process" here is a fresh connector with a fresh ledger.
 */
import { randomBytes } from 'node:crypto';
import { createCircleConnector } from '@ocmgr/connector-circle';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, processInbound, runBackfill } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const { circleFetch } = vi.hoisted(() => ({ circleFetch: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: circleFetch,
}));
// One connector a call is one process per delivery: nothing shared but the database.
vi.mock('@ocmgr/connectors', async (original) => {
  const real = await original<typeof import('@ocmgr/connectors')>();
  return {
    ...real,
    connectorForConnection: (row: { kind: string; config: Record<string, unknown> }) =>
      row.kind === 'circle' ? createCircleConnector() : real.connectorForConnection(row),
  };
});

const secret = 'synthetic-circle-secret-123456789012345678';

describe.skipIf(databaseUrl() === null)('Circle request budget across restarts', () => {
  let h: ApiHarness;
  let delivery = 0;
  let midPage: (() => Promise<unknown>) | undefined;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    circleFetch.mockReset();
    midPage = undefined;
    circleFetch.mockImplementation(async (url) => {
      const path = String(url);
      if (path.includes('community_members?'))
        return Response.json({ page: 1, per_page: 100, has_next_page: false, records: [] });
      if (path.includes('community_members/'))
        return Response.json({ id: 10, user_id: 77, community_id: 42 });
      if (path.includes('/events/'))
        return Response.json({
          id: 30,
          name: 'Event',
          space: { id: 20, community_id: 42 },
          starts_at: '2026-10-01T13:00:00Z',
          location_type: 'live_room',
        });
      const during = midPage;
      midPage = undefined;
      await during?.();
      return Response.json({ id: 42 });
    });
  });

  /** A connection whose attendance can commit: the account it names is already imported. */
  const connect = (monthlyRequestBudget: number) =>
    h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'circle',
          config: {
            communityId: '42',
            monthlyRequestBudget,
            headlessMemberId: '10',
            attendanceEvents: [{ eventId: '30', spaceId: '20' }],
          },
          credentials: { token: 'synthetic', secret },
        },
        createCircleConnector() as unknown as Connector,
      );
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('fixture');
      await tx.insert(schema.identities).values({
        connectionId: connection.id,
        sourceKind: 'circle',
        externalId: '42:user:77',
        memberId: member.id,
      });
      return connection.id;
    });
  const receipt = async (connectionId: string) => {
    const providerEventId = `budget-${++delivery}`;
    const body = {
      type: 'live_event_ended',
      data: { event_id: 30, space_id: 20, community_id: 42, community_member_id: 10 },
    };
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId,
          providerEventId,
          adapter: 'connector',
          verified: true,
          payload: body,
          rawPayload: Buffer.from(JSON.stringify(body)),
          headers: {},
        })
        .returning(),
    );
    if (!row) throw new Error('fixture');
    return row.id;
  };
  const deliver = async (connectionId: string) =>
    processInbound(
      h.t.db,
      h.workspaceId,
      await receipt(connectionId),
      nativeInboundPrepare(h.t.db),
    );
  /** One reconciliation page in a process that has never seen this connection. */
  const reconcile = (connectionId: string) =>
    runBackfill(
      h.t.db,
      h.workspaceId,
      connectionId,
      createCircleConnector() as unknown as Connector,
      { token: 'synthetic', secret },
      { pages: 1 },
    );
  const stored = async (connectionId: string) => {
    const rows = await h.t.db.tenant(h.workspaceId, async (tx) => ({
      store: await tx
        .select()
        .from(schema.pieceStore)
        .where(eq(schema.pieceStore.connectionId, connectionId)),
      state: await tx
        .select()
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, connectionId)),
      receipts: await tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, connectionId)),
    }));
    const budget = rows.store.find((row) => row.key === 'circle:budget')?.value as
      | { attempts: number }
      | undefined;
    return { attempts: budget?.attempts, ...rows };
  };

  it('keeps a delivery’s calls when the process that made them is gone', async () => {
    const connection = await connect(1000);
    await deliver(connection);
    await deliver(connection);
    expect(circleFetch).toHaveBeenCalledTimes(4);
    await reconcile(connection);
    // Four attendance calls, one reconciliation call, and every one of them counted
    // by a process that made only the last.
    expect(circleFetch).toHaveBeenCalledTimes(5);
    expect((await stored(connection)).attempts).toBe(5);
  });

  it('refuses a delivery the budget cannot pay for, however recently the process started', async () => {
    // Usable is 90% of the budget: three calls, so one delivery fits and a second does not.
    const connection = await connect(4);
    await deliver(connection);
    expect(circleFetch).toHaveBeenCalledTimes(2);
    await deliver(connection);
    expect(circleFetch).toHaveBeenCalledTimes(2);
    const { receipts } = await stored(connection);
    expect(receipts.map((row) => row.status).sort()).toEqual(['processed', 'received']);
    expect(receipts.find((row) => row.status === 'received')?.nextAttemptAt).not.toBeNull();
  });

  it('counts a burst exactly, with no revision conflict and no retry spent', async () => {
    const connection = await connect(1000);
    const burst = 12;
    await Promise.all(Array.from({ length: burst }, () => deliver(connection)));
    expect(circleFetch).toHaveBeenCalledTimes(burst * 2);
    const during = await stored(connection);
    expect(during.receipts.map((row) => row.status)).toEqual(Array(burst).fill('processed'));
    expect(during.receipts.every((row) => row.error === null)).toBe(true);
    // Nothing in the burst touched the revision-fenced store.
    expect(during.state[0]?.revision ?? 0).toBe(0);
    await reconcile(connection);
    expect((await stored(connection)).attempts).toBe(burst * 2 + 1);
  });

  it('does not let a reconciliation snapshot overwrite calls made during its page', async () => {
    const connection = await connect(1000);
    // The page's one call lands a delivery in the middle of the page: the page read
    // its store before the delivery, and commits its snapshot after it.
    midPage = () => deliver(connection);
    await reconcile(connection);
    expect(circleFetch).toHaveBeenCalledTimes(3);
    expect((await stored(connection)).state[0]?.revision).toBe(1);
    // The next page runs in a fresh process and starts from what really happened.
    await reconcile(connection);
    expect(circleFetch).toHaveBeenCalledTimes(4);
    expect((await stored(connection)).attempts).toBe(4);
  });
});
