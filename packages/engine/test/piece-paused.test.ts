import { randomBytes } from 'node:crypto';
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
import { connectionActivated } from '../src/connection-activation.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { loadCredentialRow, readCredentials, setCredentials } from '../src/credentials.js';
import { type PieceJobRuntime, pieceJobs, pollPiece } from '../src/piece-jobs.js';
import { readPieceStore } from '../src/piece-store.js';

// Pass-through, to count how often a poll goes to the vault for credentials.
vi.mock('../src/credentials.js', async (original) => {
  const actual = await original<typeof import('../src/credentials.js')>();
  return {
    ...actual,
    readCredentials: vi.fn(actual.readCredentials),
    // What the credential resolver reads with, one statement for row and key.
    loadCredentialRow: vi.fn(actual.loadCredentialRow),
  };
});

describe.skipIf(databaseUrl() === null)('paused automatic piece polling', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `pause:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function fixture(
    invoke?: PieceJobRuntime['invoke'],
    credentials: Record<string, string> = { apiKey: 'test-key' },
  ) {
    const ws = await seedWorkspace(t.system);
    const mapping = structuredClone(pieceMapping('posthog'));
    mapping.piece.triggers = [
      { name: 'fixture', kind: 'POLLING', stream: 'persons', cadence_minutes: 15 },
    ];
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const call = vi.fn<NonNullable<PieceJobRuntime['invoke']>>(
      invoke ??
        (async (_mapping, input) => ({
          ok: true,
          result: input.kind === 'trigger-poll' ? [mapping.samples[0]?.json] : null,
          store: input.store,
        })),
    );
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: vi.fn(),
      invoke: call,
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:posthog',
          config: { projectId: '1' },
          credentials,
        },
        connector,
      ),
    );
    const jobs = pieceJobs(runtime);
    const context = {
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: vi.fn(),
    };
    const change = (status: 'active' | 'paused') =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          config: {},
          status,
          connectorFor: () => connector,
        }),
      );
    const poll = () =>
      jobs.poll.run({ workspaceId: ws, connectionId: connection.id }, context as never);
    return { ws, connection, jobs, context, call, change, poll, runtime };
  }

  it.each(['paused', 'disconnected', 'needs_reauth'] as const)(
    'does not schedule or execute a poll after the connection is %s',
    async (status) => {
      const f = await fixture();
      if (status === 'paused') await f.change(status);
      else
        await t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status })
            .where(eq(schema.connections.id, f.connection.id)),
        );
      await f.jobs.sweep.run({}, f.context as never);
      expect(f.context.enqueue).not.toHaveBeenCalled();
      await f.poll();
      expect(f.call).not.toHaveBeenCalled();
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations))).toEqual([]);
      // A paused connection resumes by an update; one that cannot
      // authenticate only by a reconnect (updateConnection refuses it).
      if (status === 'paused') await f.change('active');
      else
        await t.db.tenant(f.ws, async (tx) => {
          await tx
            .update(schema.connections)
            .set({ status: 'active' })
            .where(eq(schema.connections.id, f.connection.id));
          await connectionActivated(tx, f.connection.id);
        });
      await f.poll();
      expect(f.call).toHaveBeenCalled();
    },
  );

  describe('a setup nobody finished', () => {
    const state = (f: Awaited<ReturnType<typeof fixture>>) =>
      t.db.tenant(f.ws, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, f.connection.id));
        if (!row) throw new Error('Missing piece state');
        return row;
      });
    const setState = (
      f: Awaited<ReturnType<typeof fixture>>,
      values: Partial<typeof schema.pieceStates.$inferInsert>,
    ) =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set(values)
          .where(eq(schema.pieceStates.connectionId, f.connection.id)),
      );

    it('is not polled or failed, and stops coming due every minute', async () => {
      const f = await fixture(undefined, {});
      await setState(f, { lastError: 'Piece invocation failed; verify credentials.' });
      const before = Date.now();
      await f.poll();
      expect(f.call).not.toHaveBeenCalled();
      const parked = await state(f);
      expect(parked.lastError).toBeNull();
      expect(parked.enabled).toBe(false);
      expect(parked.nextPollAt.getTime()).toBeGreaterThan(before + 10 * 60000);
      await f.jobs.sweep.run({}, f.context as never);
      expect(f.context.enqueue).not.toHaveBeenCalled();
    });

    it('polls as soon as saving the connection finishes it', async () => {
      const f = await fixture(undefined, {});
      await f.poll();
      expect(f.call).not.toHaveBeenCalled();
      await t.db.tenant(f.ws, (tx) => setCredentials(tx, f.connection.id, { apiKey: 'test-key' }));
      await f.change('active');
      expect((await state(f)).nextPollAt.getTime()).toBeLessThanOrEqual(Date.now());
      await f.poll();
      expect(f.call).toHaveBeenCalled();
    });

    it('still runs when it holds a subscription only this path can remove', async () => {
      const f = await fixture(undefined, {});
      const due = new Date(0);
      await setState(f, { enabled: true, nextPollAt: due });
      // With no credential to call with, resuming fails. The subscription must
      // not be forgotten by parking it.
      await expect(f.poll()).rejects.toThrow('Piece polling failed');
      expect((await state(f)).enabled).toBe(true);
      expect((await state(f)).lastError).not.toBeNull();
    });

    it('does not touch a finished connection', async () => {
      const f = await fixture();
      await f.poll();
      expect(f.call).toHaveBeenCalled();
    });

    it('parks a recipe-poll Zoom whose first poll already recorded it as enabled', async () => {
      const ws = await seedWorkspace(t.system);
      const mapping = pieceMapping('zoom');
      const connector = createPieceConnector(mapping) as unknown as Connector;
      const invoke = vi.fn<NonNullable<PieceJobRuntime['invoke']>>();
      const connection = await t.db.tenant(ws, async (tx) => {
        const row = await createConnection(
          tx,
          {
            kind: 'piece:zoom',
            config: {},
            credentials: { clientId: 'test-client', clientSecret: 'test-secret' },
          },
          connector,
        );
        await tx
          .update(schema.pieceStates)
          .set({ enabled: true, nextPollAt: new Date(0), lastError: 'Piece invocation failed' })
          .where(eq(schema.pieceStates.connectionId, row.id));
        return row;
      });
      const before = Date.now();
      await pollPiece(t.db, ws, connection.id, {
        connectorFor: () => connector,
        mappingFor: () => mapping,
        dispatch: vi.fn(),
        invoke,
      });
      expect(invoke).not.toHaveBeenCalled();
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      expect(row?.lastError).toBeNull();
      expect(row?.nextPollAt.getTime()).toBeGreaterThan(before + 10 * 60000);
    });

    it('parks a Typeform with a grant and no form, without refreshing or calling', async () => {
      const ws = await seedWorkspace(t.system);
      const mapping = pieceMapping('typeform');
      const connector = createPieceConnector(mapping) as unknown as Connector;
      const invoke = vi.fn<NonNullable<PieceJobRuntime['invoke']>>();
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:typeform',
            config: {},
            credentials: {
              clientId: 'test-client',
              clientSecret: 'test-secret',
              refresh_token: 'test-refresh',
            },
          },
          connector,
        ),
      );
      const before = Date.now();
      await pollPiece(t.db, ws, connection.id, {
        connectorFor: () => connector,
        mappingFor: () => mapping,
        dispatch: vi.fn(),
        invoke,
      });
      expect(invoke).not.toHaveBeenCalled();
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      expect(row?.enabled).toBe(false);
      expect(row?.nextPollAt.getTime()).toBeGreaterThan(before + 10 * 60000);
    });
  });

  describe('the vault lock', () => {
    it('recovers committed effects with credentials it could not decrypt', async () => {
      const f = await fixture();
      const effects = await pollPiece(t.db, f.ws, f.connection.id, f.runtime);
      expect(effects?.identityIds).toHaveLength(1);
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ credentialsEnc: Buffer.from('not-a-ciphertext') })
          .where(eq(schema.connections.id, f.connection.id)),
      );
      await expect(
        t.db.tenant(f.ws, (tx) => readCredentials(tx, f.connection.id)),
      ).rejects.toThrow();
      vi.mocked(readCredentials).mockClear();
      vi.mocked(loadCredentialRow).mockClear();
      await f.poll();
      expect(readCredentials).not.toHaveBeenCalled();
      expect(loadCredentialRow).not.toHaveBeenCalled();
      expect(f.runtime.dispatch).toHaveBeenCalledWith(f.context, f.ws, effects);
      expect(
        (await t.db.tenant(f.ws, (tx) => readPieceStore(tx, f.connection.id))).store[
          'ocmgr:effects'
        ],
      ).toBeUndefined();
    });

    it('goes to the vault once when polling an enabled connection, as it always did', async () => {
      const f = await fixture();
      await f.poll();
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, f.connection.id)),
      );
      vi.mocked(loadCredentialRow).mockClear();
      await f.poll();
      expect(f.call.mock.calls.length).toBeGreaterThan(1);
      expect(loadCredentialRow).toHaveBeenCalledTimes(1);
    });
  });

  it('recovers committed effects after pause without invoking the provider again', async () => {
    const f = await fixture();
    const effects = await pollPiece(t.db, f.ws, f.connection.id, f.runtime);
    expect(effects?.identityIds).toHaveLength(1);
    const calls = f.call.mock.calls.length;
    await f.change('paused');
    await f.poll();
    expect(f.call).toHaveBeenCalledTimes(calls);
    expect(f.runtime.dispatch).toHaveBeenCalledWith(f.context, f.ws, effects);
    expect(
      (await t.db.tenant(f.ws, (tx) => readPieceStore(tx, f.connection.id))).store['ocmgr:effects'],
    ).toBeUndefined();
  });

  it('rolls back fetched data and the checkpoint when paused during the provider call', async () => {
    let reached!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mapping = pieceMapping('posthog');
    const f = await fixture(async (_mapping, input) => {
      if (input.kind === 'trigger-poll') {
        reached();
        await gate;
      }
      return {
        ok: true,
        result: input.kind === 'trigger-poll' ? [mapping.samples[0]?.json] : null,
        store: input.store,
      };
    });
    const polling = f.poll();
    try {
      await entered;
      await f.change('paused');
      release();
      await expect(polling).resolves.toBeUndefined();
      expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations))).toEqual([]);
      // The page's checkpoint is rolled back with its data. The one write
      // that stands is the lifecycle's own: the trigger was enabled at the
      // vendor before the pause, and that is recorded so a retry does not
      // enable it a second time.
      const after = await t.db.tenant(f.ws, (tx) => readPieceStore(tx, f.connection.id));
      expect(after.state?.lastError).toBeNull();
      expect(after.revision).toBe(1);
      expect(after.store['ocmgr:effects']).toBeUndefined();
      expect(after.store['ocmgr:cursor'] ?? null).toBeNull();
      expect(
        (
          await t.db.tenant(f.ws, (tx) =>
            tx.select().from(schema.connections).where(eq(schema.connections.id, f.connection.id)),
          )
        )[0]?.status,
      ).toBe('paused');
      expect(
        (
          await t.db.tenant(f.ws, (tx) =>
            tx.select().from(schema.connections).where(eq(schema.connections.id, f.connection.id)),
          )
        )[0]?.lastSuccessAt,
      ).toBeNull();
    } finally {
      release();
      await polling.catch(() => {});
    }
  });
});
