import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, PieceCursor, pieceMapping } from '@ocmgr/pieces-host';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeRuntime } from '../../pieces/host/test/breadth-fakes.js';
import { runBackfill } from '../src/backfill.js';
import { validateBackfill } from '../src/backfill-jobs.js';
import {
  createConnection,
  readCredentials,
  setCredentials,
  updateConnection,
} from '../src/connections.js';
import { saveMintedCredentials } from '../src/credentials.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';

describe.skipIf(databaseUrl() === null)('piece backfill checkpoint ownership', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `checkpoints:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  async function setup(tokenName = 'access_token') {
    const workspace = await seedWorkspace(t.system);
    const runtime = fakeRuntime((url) => {
      if (url === '/playlistItems')
        return {
          status: 200,
          body: {
            items: [
              { snippet: { title: 'First', resourceId: { videoId: 'AAAAAAAAAAA' } } },
              { snippet: { title: 'Second', resourceId: { videoId: 'BBBBBBBBBBB' } } },
            ],
          },
        };
      return { status: 200, body: { items: [] } };
    });
    const connector = createPieceConnector(
      pieceMapping('youtube'),
      runtime,
    ) as unknown as Connector;
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(workspace, fn);
    const create = () =>
      run((tx) =>
        createConnection(
          tx,
          {
            kind: connector.name,
            config: { uploads_playlist: 'UUaaaaaaaaaaaaaaaaaaaaaa' },
            credentials: { [tokenName]: 'fixture-token' },
          },
          connector,
        ),
      );
    const { id } = await create();
    const page = (cursor?: unknown, dryRun = false) =>
      runBackfill(
        t.db,
        workspace,
        id,
        connector,
        {},
        {
          pages: 1,
          dryRun,
          ...(cursor === undefined ? {} : { cursor }),
        },
      );
    const durable = async () =>
      (
        await run((tx) => tx.select().from(schema.connections).where(eq(schema.connections.id, id)))
      )[0];
    return { run, id, page, durable, connector, runtime, create };
  }

  it('resumes dry-run and earlier positions, preserving exact durable legacy positions through DEK rotation', async () => {
    const { run, id, page, durable, connector, runtime, create } = await setup();
    const first = PieceCursor.parse((await page({ step: 0 }, true)).nextCursor);
    expect(first.proof).toMatch(/^[0-9a-f]{64}$/);
    expect((await durable())?.backfillCursor).toBeNull();
    const { proof: _proof, ...legacy } = first;
    const checked = (target: string, cursor: unknown) =>
      validateBackfill(run, { id: target, cursor }, () => connector);
    await checked(id, first);
    const current = await run((tx) => readCredentials(tx, id));
    await run((tx) =>
      saveMintedCredentials(
        tx,
        id,
        { ...current, access_token: 'refreshed-fixture-token' },
        current,
      ),
    );
    await checked(id, first);
    const foreign = await create();
    await expect(checked(foreign.id, first)).rejects.toThrow(/cannot be verified/);
    await expect(checked(id, legacy)).rejects.toThrow(/cannot be verified/);
    const changed = {
      ...first,
      cursor: { parentDone: true, queue: [{ id: 'BBBBBBBBBBB', title: 'Second' }] },
    };
    await expect(page(changed, true)).rejects.toThrow(/cannot be verified/);
    expect(runtime.asked.map((call) => call.url)).toEqual(['/playlistItems']);
    const emitted = PieceCursor.parse((await page(null)).nextCursor);
    expect(emitted).toEqual(first);
    expect((await durable())?.backfillCursor).toEqual(legacy);
    const second = PieceCursor.parse((await page(legacy)).nextCursor);
    await checked(id, first);
    expect((await page(first, true)).nextCursor).toEqual(second);
    await run((tx) => rotateWorkspace(tx));
    await expect(checked(id, first)).rejects.toThrow(/cannot be verified/);
    await checked(id, second);
    expect((await page(second)).done).toBe(true);
  });

  it('discards a page prepared during replacement consent', async () => {
    const { run, id, page, durable, runtime } = await setup();
    const invoke = runtime.invoke;
    if (!invoke) throw new Error('Missing fixture runtime');
    runtime.invoke = async (...args) => {
      const outcome = await invoke(...args);
      await run(async (tx) =>
        setCredentials(tx, id, {
          ...(await readCredentials(tx, id)),
          access_token: 'replacement-fixture-token',
        }),
      );
      return outcome;
    };
    await expect(page(null)).rejects.toThrow(/changed during backfill/);
    expect((await durable())?.backfillCursor).toBeNull();
  });

  it('fences a page prepared before the final credential was cleared and retains its last committed position', async () => {
    const { run, id, page, durable, runtime, connector } = await setup('token');
    const position = PieceCursor.parse((await page(null)).nextCursor);
    const before = await durable();
    const invoke = runtime.invoke;
    if (!invoke) throw new Error('Missing fixture runtime');
    runtime.invoke = async (...args) => {
      const outcome = await invoke(...args);
      await run((tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: {},
          credentials: { token: null },
          connectorFor: () => connector,
        }),
      );
      return outcome;
    };
    await expect(page(position)).rejects.toThrow(/changed during backfill/);
    expect(await durable()).toMatchObject({
      credentialsEnc: null,
      routingScopeGeneration: (before?.routingScopeGeneration ?? 0) + 1,
      backfillCursor: before?.backfillCursor,
      cursorRunId: before?.cursorRunId,
    });
  });

  it.each(['access_token', 'token'])(
    'starts a new walk after the provider %s changes, retaining committed effects',
    async (tokenName) => {
      const { run, id, page, durable, connector, runtime } = await setup(tokenName);
      const first = PieceCursor.parse((await page(null)).nextCursor);
      const previous = await run((tx) => readCredentials(tx, id));
      await run(async (tx) => {
        const loaded = await readPieceStore(tx, id);
        await writePieceStore(tx, id, loaded.revision, {
          ...loaded.store,
          'ocmgr:cursor': first.cursor,
          'ocmgr:effects': { pending: true },
        });
        await setCredentials(tx, id, { ...previous, [tokenName]: 'second-fixture-token' });
      });
      expect((await durable())?.backfillCursor).toBeNull();
      expect((await run((tx) => readPieceStore(tx, id))).store).toEqual({
        'ocmgr:effects': { pending: true },
      });
      await expect(validateBackfill(run, { id, cursor: first }, () => connector)).rejects.toThrow(
        /cannot be verified/,
      );
      await expect(page(first, true)).rejects.toThrow(/cannot be verified/);
      const fresh = PieceCursor.parse((await page()).nextCursor);
      expect(fresh.proof).not.toBe(first.proof);
      expect(runtime.asked.map((call) => call.url)).toEqual(['/playlistItems', '/playlistItems']);
    },
  );
});
