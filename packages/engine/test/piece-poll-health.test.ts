import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createPieceConnector,
  PIECE_BUSY_MESSAGE,
  PIECE_JOB_ADMISSION_MS,
  PIECE_READ_DEADLINE_MS,
  pieceMapping,
} from '@ocmgr/pieces-host';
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
import { isPermanentJobError } from '../src/errors.js';
import {
  acknowledgePieceEffects,
  ERROR_POLL_INTERVAL_MS,
  type PieceJobRuntime,
  pieceJobs,
  pollPiece,
} from '../src/piece-jobs.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { verifyConnection } from '../src/setup.js';
import { listConnections } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('piece polling health timestamps', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `health:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each([
    {
      name: 'local capacity',
      invoke: async () => ({ ok: false as const, error: 'capacity' as const }),
      lastError: PIECE_BUSY_MESSAGE,
      thrown: false,
      errorClass: 'PieceCapacityError',
    },
    {
      name: 'a provider failure',
      invoke: async () => {
        throw new Error('Bearer secret-sentinel');
      },
      lastError: 'Piece invocation failed; verify credentials and installed pin.',
      thrown: true,
      errorClass: 'PieceReadError',
    },
  ])(
    'reports $name truthfully on the poll job',
    async ({ invoke, lastError, thrown, errorClass }) => {
      const ws = await seedWorkspace(t.system);
      const mapping = pieceMapping('youtube');
      const connector = createPieceConnector(mapping) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:youtube',
            config: { uploads_playlist: `UU${'a'.repeat(22)}` },
            credentials: { access_token: 'test-token' },
          },
          connector,
        ),
      );
      const { poll } = pieceJobs({
        connectorFor: () => connector,
        mappingFor: () => mapping,
        dispatch: async () => {},
        invoke,
      } as PieceJobRuntime);
      const now = new Date();
      const logged: [string, Record<string, unknown> | undefined][] = [];
      const run = poll.run(
        { workspaceId: ws, connectionId: connection.id } as never,
        {
          db: t.db,
          now: () => now,
          jobId: randomUUID(),
          log: (message: string, fields?: Record<string, unknown>) =>
            logged.push([message, fields]),
        } as never,
      );
      if (thrown) await expect(run).rejects.toThrow('Piece polling failed');
      else await run;
      const [state] = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      expect(state?.lastError).toBe(lastError);
      // Only the provider's failure is the source's to fix.
      const [view] = await t.db.tenant(ws, (tx) => listConnections(tx));
      if (thrown) expect(view?.health).toMatchObject({ state: 'attention', reason: 'run_failed' });
      else expect(view?.health.reason).not.toBe('run_failed');
      expect(PIECE_JOB_ADMISSION_MS + PIECE_READ_DEADLINE_MS).toBeLessThan(
        (poll.queue?.expireInSeconds ?? 0) * 1000,
      );
      if (!thrown) {
        const wait = (state?.nextPollAt.getTime() ?? 0) - now.getTime();
        expect(wait).toBeGreaterThanOrEqual(30_000);
        expect(wait).toBeLessThanOrEqual(60_000);
      }
      expect(logged).toEqual([
        [
          'piece: poll failed',
          expect.objectContaining({ connection_id: connection.id, error_class: errorClass }),
        ],
      ]);
      expect(JSON.stringify(logged)).not.toContain('secret-sentinel');
    },
  );

  it.each([
    {
      description: 'provider cooldown',
      outcome: { ok: false, error: 'rate_limit', retryAfterSeconds: 3600 },
      delay: 3600000,
    },
    {
      description: 'HTTP 503',
      outcome: { ok: false, error: 'http', httpStatus: 503 },
      delay: 300000,
    },
  ] as const)(
    'honours Typeform backoff and configuration changes after $description',
    async ({ outcome, delay }) => {
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(pieceMapping('typeform')) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:typeform',
            config: { form_id: 'First1' },
            credentials: {
              access_token: 'test-token',
              secret: 'g'.repeat(32),
              webhookSigningKey: 's'.repeat(32),
            },
          },
          connector,
        ),
      );
      const save = (config: Record<string, unknown>) =>
        t.db.tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: connection.id,
            config,
            connectorFor: () => connector,
          }),
        );
      const calls: string[] = [];
      let limited = true;
      let editDuringPut = false;
      const { poll } = pieceJobs({
        connectorFor: () => connector,
        publicUrl: 'https://ocmgr.example',
        dispatch: async () => {},
        invoke: async (_mapping, input) => {
          const path = (input.propsValue.url as { url: string }).url;
          calls.push(`${input.propsValue.method} ${path.split('/')[2]}`);
          if (editDuringPut && input.propsValue.method === 'PUT') {
            editDuringPut = false;
            await save({ enabled: false });
          }
          if (limited && input.propsValue.method === 'PUT') return outcome;
          return { ok: true, result: { status: 200 }, store: input.store };
        },
      });
      const run = () =>
        poll.run({ workspaceId: ws, connectionId: connection.id }, {
          db: t.db,
          now: () => new Date(),
          log: () => {},
        } as never);
      const state = async () =>
        (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state;

      const before = Date.now();
      await expect(run()).rejects.toThrow('Piece polling failed');
      expect((await state())?.nextPollAt.getTime()).toBeGreaterThanOrEqual(before + delay);
      await run();
      expect(calls).toEqual(['PUT First1']);

      // Advance the stored deadline without changing the configuration.
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      limited = false;
      await run();
      expect((await state())?.enabled).toBe(true);
      expect((await state())?.lastError).toBeNull();
      expect(calls.splice(0)).toEqual(['PUT First1', 'PUT First1']);

      limited = true;
      await save({ form_id: 'Second2' });
      await expect(run()).rejects.toThrow('Piece polling failed');
      await run();
      expect(calls.splice(0)).toEqual(['DELETE First1', 'PUT Second2']);

      // A save wakes the connection during cooldown. Disable cleans up the
      // applied form, and re-enable subscribes the newly requested one.
      await save({ enabled: false });
      await run();
      expect((await state())?.enabled).toBe(false);
      limited = false;
      await save({ enabled: true });
      await run();
      expect(calls.splice(0)).toEqual(['DELETE First1', 'PUT Second2']);

      // The old request can fail after the operator has already disabled the connection.
      limited = true;
      editDuringPut = true;
      await save({ form_id: 'Third3' });
      await expect(run()).rejects.toThrow('Piece polling failed');
      await run();
      expect(calls).toEqual(['DELETE Second2', 'PUT Third3', 'DELETE Second2']);
      expect((await state())?.enabled).toBe(false);
    },
  );

  it('tries a piece source that was already failing once every six hours, and a healthy one again soon', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('youtube');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:youtube',
          config: { uploads_playlist: `UU${'b'.repeat(22)}` },
          credentials: { access_token: 'test-token' },
        },
        connector,
      ),
    );
    let calls = 0;
    let rateLimit: number | undefined;
    const { poll } = pieceJobs({
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async () => {
        calls++;
        if (rateLimit !== undefined)
          return { ok: false, error: 'rate_limit', retryAfterSeconds: rateLimit };
        throw new Error('provider down');
      },
    } as PieceJobRuntime);
    const now = new Date();
    const run = (retryCount = 0) =>
      poll.run(
        { workspaceId: ws, connectionId: connection.id } as never,
        {
          db: t.db,
          retryCount,
          now: () => now,
          log: () => {},
        } as never,
      );
    const state = async () =>
      (await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id))).state;
    const makeDue = (patch: Partial<typeof schema.pieceStates.$inferInsert> = {}) =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(Date.now() - 1000), ...patch })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
    const failure = async (retryCount = 0) => {
      const error = await run(retryCount).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      return error;
    };

    // A first failure on a healthy source: retried by pg-boss, polled again in five minutes.
    expect(isPermanentJobError(await failure())).toBe(false);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);

    // An early redelivery does no I/O. Even a late last retry belongs to the same job.
    expect(poll.work?.includeMetadata).toBe(true);
    await run(1);
    expect(calls).toBe(1);
    for (const retry of [1, 5]) {
      await makeDue();
      expect(isPermanentJobError(await failure(retry))).toBe(false);
      expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);
    }

    // The next scheduled poll finds it still failing: one attempt, then six hours.
    await makeDue();
    expect(isPermanentJobError(await failure())).toBe(true);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + ERROR_POLL_INTERVAL_MS);
    expect((await state())?.lastError).toBe(
      'Piece invocation failed; verify credentials and installed pin.',
    );

    await run(1);
    expect(calls).toBe(4);

    // A real provider deadline wins even for a broken source.
    rateLimit = 3600;
    await makeDue();
    expect(isPermanentJobError(await failure())).toBe(false);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + 3600_000);
    rateLimit = undefined;
    await makeDue();
    expect(isPermanentJobError(await failure())).toBe(false);
    rateLimit = Number.NaN;
    await makeDue();
    expect(isPermanentJobError(await failure())).toBe(true);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + ERROR_POLL_INTERVAL_MS);
    rateLimit = undefined;

    // Busy is local pressure, not a broken source.
    await makeDue({ lastError: PIECE_BUSY_MESSAGE });
    expect(isPermanentJobError(await failure())).toBe(false);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);

    // A connection in `error` (a failed backfill put it there) counts as already broken.
    await makeDue({ lastError: null });
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'error' })
        .where(eq(schema.connections.id, connection.id)),
    );
    expect(isPermanentJobError(await failure())).toBe(true);
    expect((await state())?.nextPollAt.getTime()).toBe(now.getTime() + ERROR_POLL_INTERVAL_MS);
    expect(calls).toBe(9);
  });

  it('wakes a repaired piece after verification, a new token or reconnect', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(pieceMapping('youtube')) as unknown as Connector;
    const { id } = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:youtube',
          config: { uploads_playlist: `UU${'c'.repeat(22)}` },
          credentials: { access_token: 'old-token' },
        },
        connector,
      ),
    );
    const state = () => t.db.tenant(ws, async (tx) => (await readPieceStore(tx, id)).state);
    const fail = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(Date.now() + ERROR_POLL_INTERVAL_MS), lastError: 'failed' })
          .where(eq(schema.pieceStates.connectionId, id)),
      );
    await fail();
    const verified = await verifyConnection((fn) => t.db.tenant(ws, fn), id, {
      connectorFor: () => ({
        ...connector,
        verify: async () => ({ ok: true, message: 'Verified.', details: {} }),
      }),
      credentialsFor: (_connector, stored) => stored,
      publicUrl: 'https://ocmgr.test',
    });
    expect(verified.ok).toBe(true);
    expect((await state())?.nextPollAt.getTime()).toBeLessThanOrEqual(Date.now());
    await fail();
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: id,
        config: {},
        credentials: { access_token: 'new-token' },
        connectorFor: () => connector,
      }),
    );
    expect((await state())?.lastError).toBeNull();
    expect((await state())?.nextPollAt.getTime()).toBeLessThanOrEqual(Date.now());
    await fail();
    await t.db.tenant(ws, (tx) => connectionActivated(tx, id));
    expect((await state())?.lastError).toBeNull();
    expect((await state())?.nextPollAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('keeps the last verify answer when the worker was too busy to try', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('youtube');
    const connector = createPieceConnector(mapping, {
      invoke: async () => ({ ok: false, error: 'capacity' }),
    }) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:youtube',
          config: { uploads_playlist: `UU${'a'.repeat(22)}` },
          credentials: { access_token: 'test-token' },
        },
        connector,
      ),
    );
    const lastVerifyAt = new Date(Date.now() - 86_400_000);
    const lastVerifyDetail = { ok: true, message: 'Verified.', details: {} };
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyAt, lastVerifyOk: true, lastVerifyDetail })
        .where(eq(schema.connections.id, connection.id)),
    );
    const result = await verifyConnection((fn) => t.db.tenant(ws, fn), connection.id, {
      connectorFor: () => connector,
      credentialsFor: (_connector, stored) => stored,
      publicUrl: 'https://ocmgr.test',
    });
    expect(result).toEqual({
      ok: false,
      message: PIECE_BUSY_MESSAGE,
      details: { retryable: true },
    });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    expect(row).toMatchObject({ lastVerifyAt, lastVerifyOk: true, lastVerifyDetail });
  });

  it('runs a poll with no transaction open and no advisory lock held', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('youtube');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:youtube',
          config: { uploads_playlist: `UU${'a'.repeat(22)}` },
          credentials: { access_token: 'test-token' },
        },
        connector,
      ),
    );
    const held: unknown[] = [];
    await pollPiece(t.db, ws, connection.id, {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_mapping, input) => {
        const { rows } = await t.pool.query(
          `select
             (select count(*)::int from pg_stat_activity
               where datname = current_database() and state like 'idle in transaction%') as open_tx,
             (select count(*)::int from pg_locks
               where locktype = 'advisory'
                 and database = (select oid from pg_database where datname = current_database())
             ) as advisory`,
        );
        held.push(rows[0]);
        return {
          ok: true,
          result: { status: 200, headers: {}, body: { items: [] } },
          store: input.store,
        };
      },
    });
    expect(held.length).toBeGreaterThan(0);
    for (const row of held) expect(row).toEqual({ open_tx: 0, advisory: 0 });
  });

  it('records successful YouTube pages and empty polls without changing activity time or refreshing replayed effects', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('youtube');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:youtube',
          config: { uploads_playlist: `UU${'a'.repeat(22)}` },
          credentials: { access_token: 'test-token' },
        },
        connector,
      ),
    );
    let empty = false;
    let fail = false;
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_mapping, input) => {
        if (fail) throw new Error('synthetic provider failure');
        const path = (input.propsValue.url as { url: string }).url;
        const items = empty
          ? []
          : path === '/playlistItems'
            ? [
                {
                  snippet: {
                    resourceId: { videoId: 'dQw4w9WgXcQ' },
                    title: 'Synthetic video',
                  },
                },
              ]
            : [mapping.samples[0]?.json];
        return {
          ok: true,
          result: { status: 200, headers: {}, body: { items } },
          store: input.store,
        };
      },
    };
    const read = async () => (await t.db.tenant(ws, (tx) => listConnections(tx)))[0];
    const due = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
    expect((await read())?.lastSuccessAt).toBeUndefined();
    const before = Date.now();
    // Actual YouTube recipe: uploads page, then its comment page.
    for (let index = 0; index < 2; index++) {
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      expect(effects).not.toBeNull();
      if (!effects) throw new Error('missing poll effects');
      await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
      if (index === 0) await due();
    }
    const populated = await read();
    expect(Date.parse(populated?.lastSuccessAt ?? '')).toBeGreaterThanOrEqual(before);
    expect(populated?.lastEventAt).toBe('2026-09-15T10:00:00.000Z');
    const identities = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    const activity = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    expect(activity).toHaveLength(1);
    expect(identities).toHaveLength(1);

    // A due empty poll still proves contact with the provider; it is not new activity.
    empty = true;
    await due();
    const emptyStarted = Date.now();
    const effects = await pollPiece(t.db, ws, connection.id, runtime);
    expect(effects?.activityIds).toEqual([]);
    const emptyResult = await read();
    expect(Date.parse(emptyResult?.lastSuccessAt ?? '')).toBeGreaterThanOrEqual(emptyStarted);
    expect(emptyResult?.lastEventAt).toBe(populated?.lastEventAt);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents))).toEqual(
      activity,
    );
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.presenceSources))).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.presenceDays))).toEqual([]);

    // Recovering committed effects and a not-yet-due tick do not invent another success.
    expect(await pollPiece(t.db, ws, connection.id, runtime)).toEqual(effects);
    expect((await read())?.lastSuccessAt).toBe(emptyResult?.lastSuccessAt);
    if (!effects) throw new Error('missing empty poll effects');
    const dispatch = vi.fn().mockRejectedValue(new Error('dispatch failed'));
    const { poll } = pieceJobs({ ...runtime, dispatch });
    const now = new Date();
    for (let i = 0; i < 2; i++) {
      await expect(
        poll.run({ workspaceId: ws, connectionId: connection.id }, {
          db: t.db,
          now: () => now,
          log: () => {},
        } as never),
      ).rejects.toThrow('Piece polling failed');
    }
    const pending = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(pending.state?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);
    expect(pending.state?.lastError).toBeNull();
    await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    expect(await pollPiece(t.db, ws, connection.id, runtime)).toBeNull();
    expect((await read())?.lastSuccessAt).toBe(emptyResult?.lastSuccessAt);

    // A webhook can commit between reading the cursor and saving the page.
    await due();
    const racing = pieceJobs({
      ...runtime,
      invoke: async (_mapping, input) => {
        await t.db.tenant(ws, async (tx) => {
          const current = await readPieceStore(tx, connection.id);
          await writePieceStore(tx, connection.id, current.revision, current.store);
        });
        return { ok: true, result: { status: 200, body: { items: [] } }, store: input.store };
      },
    });
    await expect(
      racing.poll.run({ workspaceId: ws, connectionId: connection.id }, {
        db: t.db,
        now: () => now,
        log: () => {},
      } as never),
    ).rejects.toThrow('Piece polling failed');
    const raced = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(raced.state?.lastError).toBeNull();
    expect(raced.state?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);

    fail = true;
    await due();
    await expect(pollPiece(t.db, ws, connection.id, runtime)).rejects.toThrow(
      'synthetic provider failure',
    );
    expect((await read())?.lastSuccessAt).toBe(emptyResult?.lastSuccessAt);
    expect((await read())?.lastEventAt).toBe(populated?.lastEventAt);
  });
});
