/**
 * A capped piece poll parks its source instead of queueing a copy of itself.
 *
 * The queue's singleton policy holds one *active* poll per source, not one
 * queued: a poll that re-sent itself on every cap check, while the minute
 * sweep kept sending a new one for the still-due source, grew one endless
 * chain per sweep for the life of the cap.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { createBillingWriter, schema } from '@ocmgr/db';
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
import { type PieceJobRuntime, pieceJobs } from '../src/piece-jobs.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('piece polling at the usage cap', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `cap:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('pauses the PostHog presence exception after plan lapse and resumes on payment', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const call = vi.fn<NonNullable<PieceJobRuntime['invoke']>>(async (_mapping, input) => ({
      ok: true,
      result: input.kind === 'trigger-poll' ? [] : null,
      store: input.store,
    }));
    const jobs = pieceJobs({
      billingMode: 'polar',
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: vi.fn(),
      invoke: call,
    });
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:posthog',
          config: { projectId: '1', presenceEnabled: true },
          credentials: { apiKey: 'k' },
        },
        connector,
      ),
    );
    const billing = createBillingWriter(t.pool);
    await billing.writePlan(ws, {
      status: 'canceled',
      endsAt: new Date(Date.now() - 31 * 86400000),
    });
    const context = { db: t.db, now: () => new Date(), log: () => {}, enqueue: vi.fn() };
    const payload = { workspaceId: ws, connectionId: connection.id };
    await jobs.poll.run(payload, context as never);
    expect(call).not.toHaveBeenCalled();
    expect(context.enqueue).not.toHaveBeenCalled();
    await billing.writePlan(ws, { status: 'active', endsAt: new Date(Date.now() + 86400000) });
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(0) })
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    await jobs.poll.run(payload, context as never);
    expect(call).toHaveBeenCalled();
  });

  it('parks a capped source, sends nothing, and polls again once the cap lifts', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const call = vi.fn<NonNullable<PieceJobRuntime['invoke']>>(async (_mapping, input) => ({
      ok: true,
      result: input.kind === 'trigger-poll' ? [] : null,
      store: input.store,
    }));
    const jobs = pieceJobs({
      billingMode: 'polar',
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: vi.fn(),
      invoke: call,
    });
    const connection = await t.db.tenant(ws, async (tx) => {
      const c = await createConnection(
        tx,
        { kind: 'piece:posthog', config: { projectId: '1' }, credentials: { apiKey: 'k' } },
        connector,
      );
      await setWorkspaceSettings(tx, { usageCapEvents: 0 }, 'polar');
      return c;
    });
    await createBillingWriter(t.pool).writePlan(ws, { includedEvents: 0 });
    const context = { db: t.db, now: () => new Date(), log: () => {}, enqueue: vi.fn() };
    const nextPollAt = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx
            .select({ at: schema.pieceStates.nextPollAt })
            .from(schema.pieceStates)
            .where(eq(schema.pieceStates.connectionId, connection.id)),
        )
      )[0]?.at;

    await jobs.sweep.run({}, context as never);
    expect(context.enqueue).toHaveBeenCalledTimes(1);
    context.enqueue.mockClear();

    const started = Date.now();
    await jobs.poll.run({ workspaceId: ws, connectionId: connection.id }, context as never);
    expect(call).not.toHaveBeenCalled();
    // No copy of itself: the source is parked instead.
    expect(context.enqueue).not.toHaveBeenCalled();
    expect((await nextPollAt())?.getTime()).toBeGreaterThanOrEqual(started + 14 * 60_000);
    // So the next sweep has nothing to send.
    await jobs.sweep.run({}, context as never);
    expect(context.enqueue).not.toHaveBeenCalled();

    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { usageCapEvents: null }, 'polar');
      await tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(Date.now() - 1000) })
        .where(eq(schema.pieceStates.connectionId, connection.id));
    });
    await jobs.poll.run({ workspaceId: ws, connectionId: connection.id }, context as never);
    expect(call).toHaveBeenCalled();
  });
});
