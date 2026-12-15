import * as registry from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, processInbound, recordInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';
import { nativeInboundPrepare, nativeWebhookRouter } from '../src/native-webhooks.js';

describe.skipIf(databaseUrl() === null)('stored config at native webhook preparation', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  it('passes only connector settings to a strict webhook adapter', async () => {
    vi.stubEnv('OCMGR_WEBHOOK_CONNECTION_CACHE_MS', '0');
    const handleWebhook = vi.fn<NonNullable<Connector['handleWebhook']>>(async (ctx) => {
      expect(ctx.config).toEqual({ org: 'org' });
      return { fragments: [], activities: [] };
    });
    const verifyWebhook = vi.fn<NonNullable<Connector['verifyWebhook']>>(async (ctx) => {
      expect(ctx.config).toEqual({ org: 'org' });
    });
    const webhookIntake = vi.fn<NonNullable<Connector['webhookIntake']>>(async (ctx) => {
      expect(ctx.config).toEqual({ org: 'org' });
      return { providerEventId: 'strict-intake' };
    });
    const connector: Connector = {
      name: 'github',
      source: 'github',
      configSchema: z.strictObject({ org: z.string() }),
      cursorSchema: z.unknown(),
      setup: { inputs: [], humanSteps: [], verify: { description: 'Fixture' } },
      verify: async () => ({ ok: true, message: 'OK', details: {} }),
      discover: async () => ({}),
      backfill: async () => ({ fragments: [], activities: [], stats: {}, nextCursor: null }),
      handleWebhook,
      verifyWebhook,
      webhookIntake,
    };
    vi.spyOn(registry, 'connectorForConnection').mockReturnValue(connector);
    const ws = await seedWorkspace(h.system);
    const row = await h.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'github', config: { org: 'org' } }, connector),
    );
    expect(row.config.connector).toBe('github');
    const app = nativeWebhookRouter({ db: h.db });
    const request = (id = row.id) =>
      app.request(`/webhooks/github/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'ping' },
        body: '{}',
      });
    const first = await request();
    expect(first.status).toBe(202);
    const firstReceipt = z.record(z.string(), z.unknown()).parse(await first.json());
    expect(verifyWebhook).toHaveBeenCalledOnce();
    expect(webhookIntake).toHaveBeenCalledOnce();
    expect(handleWebhook).not.toHaveBeenCalled();
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toEqual([]);
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.observations))).toEqual([]);
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents))).toEqual([]);
    await h.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { ...row.config, typo: true } })
        .where(eq(schema.connections.id, row.id)),
    );
    // The storage selector alone is removed; genuine unknown settings still fail closed.
    app.onError((_error, c) => c.json({ error: 'invalid settings' }, 401));
    expect((await request()).status).toBe(401);
    expect(verifyWebhook).toHaveBeenCalledOnce();
    expect(webhookIntake).toHaveBeenCalledOnce();
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents))).toHaveLength(1);
    await h.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: row.config })
        .where(eq(schema.connections.id, row.id)),
    );
    const replay = await request(row.id.toUpperCase());
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ ...firstReceipt, duplicate: true });
    expect(await h.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents))).toHaveLength(1);
    const receipt = await h.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId: row.id,
        raw: Buffer.from('{}'),
        headers: { 'x-github-event': 'ping' },
        verified: true,
        adapter: 'connector',
      }),
    );
    await processInbound(h.db, ws, receipt.inbound_event_id, nativeInboundPrepare(h.db));
    expect(handleWebhook).toHaveBeenCalledOnce();
  });
});
