import { randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob, validateBackfill } from '../src/backfill-jobs.js';
import {
  ConnectionSchemeDowngradeError,
  ConnectionScopeChangeError,
  createConnection,
  updateConnection,
} from '../src/connections.js';
import { classifyError } from '../src/errors.js';
import { readPieceStore } from '../src/piece-store.js';

// Exercise strict provider schemas together with native-runtime contracts,
// including engine metadata.
function fixture(): Connector {
  return {
    name: 'discourse',
    source: 'discourse',
    durableState: true,
    polling: { intervalMinutes: 15, defaultEnabled: true, walk: 'reconciliation' },
    identityScopeKeys: ['baseUrl'],
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    configSchema: z.strictObject({
      baseUrl: z.url(),
      enabled: z.boolean().default(true),
      pageSize: z.number().int().positive().default(10),
    }),
    cursorSchema: z.strictObject({ page: z.number().int().positive() }),
    verify: async () => ({ ok: true, message: 'fixture', details: {} }),
    discover: async () => ({}),
    backfill: async (ctx) => ({
      fragments: [],
      activities: [],
      nextCursor: null,
      stats: {},
      pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
    }),
  };
}

describe.skipIf(databaseUrl() === null)('merged strict config and native runtime', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([false, true])('keeps scope and checkpoints on update (replace=%s)', async (replace) => {
    const ws = await seedWorkspace(t.system);
    const connector = fixture();
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: connector.name, config: { baseUrl: 'https://a.example' } },
        connector,
      ),
    );
    await runBackfill(t.db, ws, row.id, connector, {});
    const before = await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id));
    const update = (config: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: row.id,
          connectorFor: () => connector,
          config,
          replace,
        }),
      );
    const config = { ...(replace ? { baseUrl: 'https://a.example' } : {}), pageSize: 5 };
    const result = await update(config);
    expect(result.config).toMatchObject({
      connector: 'discourse',
      baseUrl: 'https://a.example',
      pageSize: 5,
    });
    for (const invalid of [
      { ...config, connector: 'other' },
      { ...config, pageSzie: 7 },
    ])
      await expect(update(invalid)).rejects.toBeInstanceOf(z.ZodError);
    await expect(update({ ...config, baseUrl: 'https://b.example' })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    // A respelling of the same forum is not a repoint, because
    // the erasure scope reads it as the same instance.
    const respelled = await update({ ...config, baseUrl: 'https://www.A.example/' });
    expect(respelled.config).toMatchObject({ baseUrl: 'https://www.A.example/' });
    // The same forum over plain http is a downgrade, refused with
    // a hint; path case is part of the instance.
    const downgrade = update({ ...config, baseUrl: 'http://a.example' });
    await expect(downgrade).rejects.toBeInstanceOf(ConnectionSchemeDowngradeError);
    await expect(downgrade).rejects.toMatchObject({ key: 'baseUrl' });
    expect(classifyError(new ConnectionSchemeDowngradeError('baseUrl'))).toMatchObject({
      code: 'USAGE',
      hint: expect.stringContaining('https'),
    });
    await expect(update({ ...config, baseUrl: 'https://a.example/Forum' })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    await expect(update({ ...config, baseUrl: 'https://a.example:8443' })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    await update({ ...config, baseUrl: 'https://a.example' });
    const after = await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id));
    expect(after.revision).toBe(before.revision);
    expect(after.store).toEqual(before.store);
    const [saved] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, row.id)),
    );
    expect(saved?.config).toEqual(result.config);
  });

  it('replays a committed receipt without fetching or advancing strict native state twice', async () => {
    const ws = await seedWorkspace(t.system);
    const backfill = vi.fn<Connector['backfill']>(async (ctx, cursor) => {
      expect(ctx.config).toEqual({ baseUrl: 'https://a.example', enabled: true, pageSize: 10 });
      expect(cursor).toBeNull();
      return {
        fragments: [],
        activities: [],
        stats: {},
        nextCursor: { page: 2 },
        pieceStore: { count: Number(ctx.pieceStore?.count ?? 0) + 1 },
      };
    });
    const connector = { ...fixture(), backfill };
    const row = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: connector.name, config: { baseUrl: 'https://a.example' } },
        connector,
      ),
    );
    await validateBackfill(
      (fn) => t.db.tenant(ws, fn),
      { id: row.id },
      () => connector,
    );
    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    const enqueue = vi
      .fn()
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValue('queued');
    const ctx = {
      db: t.db,
      jobId: randomUUID(),
      jobName: job.name,
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    const payload = { workspaceId: ws, connectionId: row.id, deferrals: 0, scheduled: true };
    await expect(job.run(payload, ctx)).rejects.toThrow('queue unavailable');
    await job.run(payload, ctx);
    expect(backfill).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]).toEqual(enqueue.mock.calls[0]);
    expect(enqueue.mock.calls[1]?.[1]).toMatchObject({
      cursor: { page: 2 },
      continuation: true,
      scheduled: true,
    });
    expect(await t.db.tenant(ws, (tx) => readPieceStore(tx, row.id))).toMatchObject({
      revision: 1,
      store: { count: 1 },
    });
  });
});
